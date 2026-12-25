package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type fitoutFinding struct {
	RuleID string
	File   string
	Line   int
	Detail string
}

const maxReportedFindingsInDetail = 5

func formatFitoutFindings(headline string, findings []fitoutFinding) string {
	n := len(findings)
	if n == 0 {
		return ""
	}
	limit := n
	if limit > maxReportedFindingsInDetail {
		limit = maxReportedFindingsInDetail
	}
	parts := make([]string, 0, limit+1)
	for i := 0; i < limit; i++ {
		f := findings[i]
		if f.Line > 0 {
			parts = append(parts, fmt.Sprintf("[%s] %s:%d %s", f.RuleID, f.File, f.Line, f.Detail))
		} else {
			parts = append(parts, fmt.Sprintf("[%s] %s %s", f.RuleID, f.File, f.Detail))
		}
	}
	if n > limit {
		parts = append(parts, fmt.Sprintf("(+%d more)", n-limit))
	}
	return fmt.Sprintf("%d %s: %s", n, headline, strings.Join(parts, "; "))
}

// runFitoutBundleSuite certifies an external FDBase industry Fit-Out bundle directory
// (or manifest file path) against ManifestV2/V1 validity, plaintext secret hygiene,
// SKILL.md frontmatter & prompt-injection/shell-escape safety, 12-slot & entryUrl
// compliance, and L1 Tone IR declarative schema invariants.
func runFitoutBundleSuite(targetPath string) *Report {
	return runFitoutBundleSuiteWithOpts(context.Background(), targetPath, fitoutSuiteOptions{})
}

func runFitoutBundleSuiteWithOpts(ctx context.Context, targetPath string, opts fitoutSuiteOptions) *Report {
	started := time.Now()
	rep := newReport("fitout", "FDBase Fit-Out Bundle Conformance", targetPath)

	bundleDir, manifestPath, err := resolveFitoutTarget(targetPath)
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.resolve",
			Category:   "fitout",
			Name:       "Resolve Fit-Out Bundle Directory & Manifest",
			Status:     StatusFail,
			Required:   true,
			Detail:     err.Error(),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}

	runFitoutDirChecksWithOpts(rep, bundleDir, manifestPath, opts)
	if opts.LiveVerify {
		rep.Metadata["live_verify"] = true
		rep.addCheck(runFitoutLivePlanCheck(ctx, bundleDir, opts, rep))
	}
	rep.finalizeFitout(started)
	return rep
}

func runFitoutDirChecks(rep *Report, bundleDir, manifestPath string) {
	runFitoutDirChecksWithOpts(rep, bundleDir, manifestPath, fitoutSuiteOptions{})
}

func runFitoutDirChecksWithOpts(rep *Report, bundleDir, manifestPath string, opts fitoutSuiteOptions) {
	// 1. ManifestV2 (or V1 compatible) validation.
	mCheck, mV2, mV1 := checkFitoutManifest(manifestPath, rep)
	rep.addCheck(mCheck)

	// Collect declared manifest scopes so SKILL.md frontmatter cannot escalate privileges.
	declaredScopes := make(map[string]bool)
	if mV2 != nil {
		for _, s := range mV2.DeclaredScopes {
			declaredScopes[strings.ToLower(strings.TrimSpace(s))] = true
		}
		for _, s := range mV2.Permissions.Scopes {
			declaredScopes[strings.ToLower(strings.TrimSpace(s))] = true
		}
	}

	// 2. Plaintext secrets / API keys / private keys scan across all bundle files & archives.
	rep.addCheck(checkFitoutBundleSecrets(bundleDir))

	// 3. SKILL.md frontmatter & anti-injection / shell-escape security scan (SSOT via extsdk).
	rep.addCheck(checkFitoutSkillFiles(bundleDir, declaredScopes, mV1))

	// 4. Tone IR 12-slot & entryUrl compliance (SSOT via extsdk).
	rep.addCheck(checkFitoutUISlotsAndEntryURLs(mV2, mV1))

	// 5. L1 Tone IR declarative widget schema & XSS scan (tone-blocks.json, blocks/*.json, inline V2).
	rep.addCheck(checkFitoutToneIRFiles(bundleDir, mV2, mV1))

	// 6. PostgreSQL app_<slug> schema isolation naming contract.
	rep.addCheck(checkFitoutSchemaIsolation(mV2))

	// 7. Fit-Out overlay-*.json default documents (valid JSON object, zero secrets, valid schema_name if set).
	rep.addCheck(checkFitoutOverlayDefaults(bundleDir))

	// 8. Fit-Out tables/*.json formula parser, FX() arity, 7 view kinds, and fitout.json requires_core_version.
	rep.addCheck(checkFitoutTablesAndCoreVersion(bundleDir, opts.CoreVersion))

	// 9. Gold metadata & operational excellence (non-required: warn -> Silver, pass -> Gold).
	if mV2 != nil {
		rep.addCheck(checkFitoutGoldReadiness(mV2, mV1))
	}
}

func resolveFitoutTarget(targetPath string) (bundleDir string, manifestPath string, err error) {
	clean := strings.TrimSpace(targetPath)
	if clean == "" {
		return "", "", fmt.Errorf("fitout target path is required")
	}
	info, statErr := os.Stat(clean)
	if statErr != nil {
		return "", "", fmt.Errorf("stat %q: %w", clean, statErr)
	}
	if !info.IsDir() {
		return filepath.Dir(clean), clean, nil
	}
	for _, candidate := range []string{"fdbase-extension.json", "manifest.json"} {
		p := filepath.Join(clean, candidate)
		if fi, sErr := os.Stat(p); sErr == nil && !fi.IsDir() {
			return clean, p, nil
		}
	}
	return "", "", fmt.Errorf("bundle directory %q missing fdbase-extension.json (or manifest.json)", clean)
}

func checkFitoutManifest(manifestPath string, rep *Report) (CheckResult, *extsdk.ManifestV2, *extsdk.Manifest) {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.manifest",
		Category: "manifest",
		Name:     "ManifestV2 / ManifestV1 Schema & Capability Contract",
		Required: true,
	}

	data, err := os.ReadFile(manifestPath)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("read manifest: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, nil, nil
	}
	var peek struct {
		SchemaVersion string `json:"schemaVersion"`
	}
	if err := json.Unmarshal(data, &peek); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid manifest JSON: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, nil, nil
	}

	switch peek.SchemaVersion {
	case extsdk.SchemaVersionV2:
		mV2, vErr := extsdk.ParseManifestV2(data)
		if vErr != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("ManifestV2 validation failed: %v", vErr)
			res.DurationMS = time.Since(start).Milliseconds()
			return res, nil, nil
		}
		rep.Metadata["schema_version"] = mV2.SchemaVersion
		rep.Metadata["id"] = mV2.ID
		rep.Metadata["slug"] = mV2.Slug
		rep.Metadata["version"] = mV2.Version
		rep.Metadata["tier"] = mV2.Runtime.Tier
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("ManifestV2 %q (%s@%s, provides=%d, uiSlots=%d) valid",
			mV2.ID, mV2.Slug, mV2.Version, len(mV2.Provides), len(mV2.UISlots))
		res.DurationMS = time.Since(start).Milliseconds()
		return res, mV2, nil

	case extsdk.SchemaVersionV1:
		mV1, vErr := extsdk.ParseManifest(data)
		if vErr != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("ManifestV1 validation failed: %v", vErr)
			res.DurationMS = time.Since(start).Milliseconds()
			return res, nil, nil
		}
		mV2 := extsdk.FromManifestV1(mV1)
		rep.Metadata["schema_version"] = mV1.SchemaVersion
		rep.Metadata["id"] = mV1.ID
		rep.Metadata["slug"] = mV1.Slug
		rep.Metadata["version"] = mV1.Version
		rep.Metadata["tier"] = mV1.Runtime.Tier
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("ManifestV1 %q (%s@%s, upgraded cleanly to ManifestV2) valid",
			mV1.ID, mV1.Slug, mV1.Version)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, mV2, mV1

	default:
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unsupported schemaVersion %q; expected %q or %q",
			peek.SchemaVersion, extsdk.SchemaVersionV2, extsdk.SchemaVersionV1)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, nil, nil
	}
}

func checkFitoutUISlotsAndEntryURLs(mV2 *extsdk.ManifestV2, mV1 *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.ui_slots",
		Category: "ui",
		Name:     "12 Standard UI Slots & Safe entryUrl Compliance",
		Required: true,
	}

	if mV2 == nil && mV1 == nil {
		res.Status = StatusFail
		res.Detail = "cannot verify UI slots without valid manifest"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	var findings []fitoutFinding
	checkedSlots := 0
	checkedEntries := 0
	if mV2 != nil {
		seenIDs := make(map[string]bool, len(mV2.UISlots))
		for i, sl := range mV2.UISlots {
			checkedSlots++
			if !extsdk.IsStandardUISlot(sl.Slot) {
				findings = append(findings, fitoutFinding{
					RuleID: "UI-SLOT-001",
					File:   fmt.Sprintf("uiSlots[%d](%s)", i, sl.ID),
					Detail: fmt.Sprintf("unknown non-standard UI slot %q (must be one of the 12 standard slots)", sl.Slot),
				})
			}
			if seenIDs[sl.ID] {
				findings = append(findings, fitoutFinding{
					RuleID: "UI-SLOT-002",
					File:   fmt.Sprintf("uiSlots[%d]", i),
					Detail: fmt.Sprintf("duplicate slot contribution id %q", sl.ID),
				})
			}
			seenIDs[sl.ID] = true
			if strings.TrimSpace(sl.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(sl.Entry) {
					findings = append(findings, fitoutFinding{
						RuleID: "UI-ENTRY-001",
						File:   fmt.Sprintf("uiSlots[%d](%s)", i, sl.ID),
						Detail: fmt.Sprintf("unsafe entryUrl %q", sl.Entry),
					})
				}
			}
		}
	}

	if mV1 != nil && mV1.Contributes.UI != nil {
		for _, blk := range mV1.Contributes.UI.Blocks {
			if strings.TrimSpace(blk.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(blk.Entry) {
					findings = append(findings, fitoutFinding{
						RuleID: "UI-ENTRY-001",
						File:   fmt.Sprintf("contributes.ui.blocks[%s]", blk.ID),
						Detail: fmt.Sprintf("unsafe entry %q", blk.Entry),
					})
				}
			}
		}
		for _, p := range mV1.Contributes.UI.Panels {
			if strings.TrimSpace(p.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(p.Entry) {
					findings = append(findings, fitoutFinding{
						RuleID: "UI-ENTRY-001",
						File:   fmt.Sprintf("contributes.ui.panels[%s]", p.ID),
						Detail: fmt.Sprintf("unsafe entry %q", p.Entry),
					})
				}
			}
		}
		for _, v := range mV1.Contributes.UI.Views {
			if strings.TrimSpace(v.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(v.Entry) {
					findings = append(findings, fitoutFinding{
						RuleID: "UI-ENTRY-001",
						File:   fmt.Sprintf("contributes.ui.views[%s]", v.ID),
						Detail: fmt.Sprintf("unsafe entry %q", v.Entry),
					})
				}
			}
		}
		for _, w := range mV1.Contributes.UI.Widgets {
			if strings.TrimSpace(w.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(w.Entry) {
					findings = append(findings, fitoutFinding{
						RuleID: "UI-ENTRY-001",
						File:   fmt.Sprintf("contributes.ui.widgets[%s]", w.ID),
						Detail: fmt.Sprintf("unsafe entry %q", w.Entry),
					})
				}
			}
		}
	}

	if len(findings) > 0 {
		res.Status = StatusFail
		res.Detail = formatFitoutFindings("UI slot/entryUrl violation(s)", findings)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d UI slot(s) within 12-slot contract; %d entryUrl(s) verified safe", checkedSlots, checkedEntries)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// isSafeFitoutEntryURL validates either a safe Web Shell iframe entryUrl (/apps/... or /api/v1/ext/...
// via canonical extsdk.ValidateUIEntryURL) or a bundle-local relative asset path (./tone-blocks.json).
func isSafeFitoutEntryURL(raw string) bool {
	if raw == "" {
		return false
	}
	if strings.HasPrefix(raw, "/") {
		_, ok := extsdk.ValidateUIEntryURL(raw)
		return ok
	}
	return isSafeRelativeEntryStrict(raw)
}

func isSafeRelativeEntryStrict(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed != raw {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return false
		}
	}
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "%2e") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%00") {
		return false
	}
	if strings.HasPrefix(trimmed, "/") || strings.Contains(trimmed, ":") {
		return false
	}
	return !hasTraversalSegment(strings.TrimPrefix(trimmed, "./"))
}

func hasTraversalSegment(p string) bool {
	for len(p) > 0 {
		var seg string
		if idx := strings.IndexByte(p, '/'); idx >= 0 {
			seg = p[:idx]
			p = p[idx+1:]
		} else {
			seg = p
			p = ""
		}
		if seg == ".." || seg == "." {
			return true
		}
	}
	return false
}

func checkFitoutGoldReadiness(mV2 *extsdk.ManifestV2, mV1 *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.gold_readiness",
		Category: "certification",
		Name:     "Gold Fit-Out Readiness (Bilingual, Least-Privilege, x-secret)",
		Required: false,
	}

	var warns []string
	hasEn, hasZh := hasBilingualEntries(mV2.Name)
	descEn, descZh := hasBilingualEntries(mV2.Description)
	if !hasEn || !hasZh {
		warns = append(warns, "name should provide both en and zh-CN")
	}
	if !descEn && !descZh {
		warns = append(warns, "description should provide localized summary")
	}
	if len(mV2.DeclaredScopes) == 0 && len(mV2.Permissions.Scopes) == 0 && strings.TrimSpace(mV2.Permissions.RequiredRole) == "" {
		warns = append(warns, "declare least-privilege declaredScopes or permissions")
	}
	if mV1 != nil {
		secCheck := checkGoldConfigSchemaSecrets(mV1)
		if secCheck.Status == StatusWarn {
			warns = append(warns, secCheck.Detail)
		}
	} else if len(mV2.ConfigSchema) > 0 {
		secCheck := checkGoldConfigSchemaSecrets(mV2.ToManifestV1())
		if secCheck.Status == StatusWarn {
			warns = append(warns, secCheck.Detail)
		}
	}

	if len(warns) > 0 {
		res.Status = StatusWarn
		res.Detail = strings.Join(warns, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	res.Status = StatusPass
	res.Detail = "bilingual metadata, least-privilege scopes, and x-secret hygiene satisfy Gold Fit-Out standard"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func isValidAppSchemaName(name string) bool {
	if len(name) < 6 || len(name) > 53 || !strings.HasPrefix(name, "app_") {
		return false
	}
	rest := name[4:]
	if rest[0] < 'a' || rest[0] > 'z' {
		return false
	}
	for i := 1; i < len(rest); i++ {
		c := rest[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func checkFitoutSchemaIsolation(mV2 *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.schema_isolation",
		Category: "isolation",
		Name:     "PostgreSQL app_<slug> Schema Isolation Contract",
		Required: true,
	}
	if mV2 == nil {
		res.Status = StatusFail
		res.Detail = "cannot verify schema isolation without valid manifest"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	if mV2.Storage == nil {
		res.Status = StatusPass
		res.Detail = "no dedicated PG schema declared (declarative/stateless bundle)"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	schemaName := strings.TrimSpace(mV2.Storage.SchemaName)
	if mV2.Storage.PGIsolation == extsdk.IsolationAppSchema && schemaName == "" {
		res.Status = StatusFail
		res.Detail = "storage.pgIsolation=app_schema requires storage.schemaName matching ^app_[a-z][a-z0-9_]{1,48}$"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	if schemaName != "" {
		if !isValidAppSchemaName(schemaName) {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("invalid storage.schemaName %q (must match ^app_[a-z][a-z0-9_]{1,48}$)", schemaName)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("storage.pgIsolation=%q with isolated schema %q verified", mV2.Storage.PGIsolation, schemaName)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("storage.pgIsolation=%q verified (no dedicated app_<slug> schema required)", mV2.Storage.PGIsolation)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkFitoutOverlayDefaults(bundleDir string) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.overlay_defaults",
		Category: "overlay",
		Name:     "Fit-Out Overlay Defaults (overlay-*.json) Integrity & Hygiene",
		Required: true,
	}

	var findings []fitoutFinding
	checked := 0
	walkErr := filepath.WalkDir(bundleDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "OVL-WALK-001",
				File:   path,
				Detail: err.Error(),
			})
			return nil
		}
		if d.IsDir() {
			return nil
		}
		lowerName := strings.ToLower(d.Name())
		if !strings.HasPrefix(lowerName, "overlay-") || !strings.HasSuffix(lowerName, ".json") {
			return nil
		}
		rel, rErr := filepath.Rel(bundleDir, path)
		if rErr != nil {
			rel = d.Name()
		}
		checked++

		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "OVL-READ-001",
				File:   rel,
				Detail: readErr.Error(),
			})
			return nil
		}
		var doc map[string]any
		if uErr := json.Unmarshal(raw, &doc); uErr != nil || doc == nil {
			findings = append(findings, fitoutFinding{
				RuleID: "OVL-JSON-001",
				File:   rel,
				Detail: "must be a valid JSON object",
			})
			return nil
		}
		for _, secHit := range scanBytesForSecrets(rel, raw) {
			findings = append(findings, secHit)
		}
		for _, objKey := range []string{"base_defaults", "bundle_config"} {
			if rawVal, exists := doc[objKey]; exists && rawVal != nil {
				if _, ok := rawVal.(map[string]any); !ok {
					findings = append(findings, fitoutFinding{
						RuleID: "OVL-SCHEMA-001",
						File:   rel,
						Detail: fmt.Sprintf("%q must be a JSON object", objKey),
					})
				}
			}
		}
		if sn, ok := doc["schema_name"].(string); ok && strings.TrimSpace(sn) != "" {
			if !isValidAppSchemaName(strings.TrimSpace(sn)) {
				findings = append(findings, fitoutFinding{
					RuleID: "OVL-SCHEMA-002",
					File:   rel,
					Detail: fmt.Sprintf("schema_name %q must match ^app_[a-z][a-z0-9_]{1,48}$", sn),
				})
			}
		}
		return nil
	})
	if walkErr != nil {
		findings = append(findings, fitoutFinding{
			RuleID: "OVL-WALK-002",
			File:   bundleDir,
			Detail: walkErr.Error(),
		})
	}

	if len(findings) > 0 {
		res.Status = StatusFail
		res.Detail = formatFitoutFindings("overlay default violation(s)", findings)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	res.Status = StatusPass
	if checked == 0 {
		res.Detail = "no overlay-*.json defaults present (optional)"
	} else {
		res.Detail = fmt.Sprintf("%d overlay-*.json default file(s) validated as clean JSON objects with zero secrets", checked)
	}
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}
