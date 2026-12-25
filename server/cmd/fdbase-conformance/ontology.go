package main

import (
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func runOntologyCommand(args []string, globalJSON, globalMD bool, env cliEnv) int {
	fsFlags := flag.NewFlagSet("ontology", flag.ContinueOnError)
	fsFlags.SetOutput(env.stderr)

	var jsonOut, mdOut bool
	fsFlags.BoolVar(&jsonOut, "json", globalJSON, "Emit machine-readable JSON certification report")
	fsFlags.BoolVar(&mdOut, "markdown", globalMD, "Emit Markdown certification report")
	fsFlags.BoolVar(&mdOut, "md", globalMD, "Alias for --markdown")

	normalizedArgs := reorderFlagsFirst(args, nil)
	if err := fsFlags.Parse(normalizedArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitPass
		}
		return exitFail
	}
	if globalJSON {
		jsonOut = true
	}
	if globalMD {
		mdOut = true
	}

	if fsFlags.NArg() != 1 {
		fmt.Fprintln(env.stderr, "error: ontology requires exactly one path argument: fdbase-conformance ontology <path/to/ontology.yaml|dir>")
		return exitFail
	}

	rep := runOntologyTargetSuite(fsFlags.Arg(0))
	return emitReport(env, rep, jsonOut, mdOut)
}

func runOntologyTargetSuite(target string) *Report {
	started := time.Now()
	info, err := os.Stat(target)
	if err != nil {
		rep := newReport("ontology", "FDBase Open Enterprise Ontology", target)
		rep.addCheck(CheckResult{
			ID:         "ontology.read_target",
			Category:   "ontology",
			Name:       "Locate Ontology Schema Target",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("stat target: %v", err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		finalizeOntologyReport(rep, started)
		return rep
	}

	if !info.IsDir() {
		return runOntologyFileSuite(target)
	}

	var files []string
	walkErr := filepath.WalkDir(target, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") && p != target {
				return filepath.SkipDir
			}
			return nil
		}
		name := strings.ToLower(d.Name())
		if name == "ontology.yaml" || name == "ontology.yml" || name == "ontology.json" ||
			strings.HasSuffix(name, ".ontology.yaml") || strings.HasSuffix(name, ".ontology.yml") || strings.HasSuffix(name, ".ontology.json") {
			files = append(files, p)
		}
		return nil
	})
	rep := newReport("ontology", "FDBase Open Enterprise Ontology", target)
	if walkErr != nil {
		rep.addCheck(CheckResult{
			ID:         "ontology.discover_files",
			Category:   "ontology",
			Name:       "Discover Ontology Schema Files",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("walk directory: %v", walkErr),
			DurationMS: time.Since(started).Milliseconds(),
		})
		finalizeOntologyReport(rep, started)
		return rep
	}
	sort.Strings(files)
	if len(files) == 0 {
		rep.addCheck(CheckResult{
			ID:         "ontology.discover_files",
			Category:   "ontology",
			Name:       "Discover Ontology Schema Files",
			Status:     StatusFail,
			Required:   true,
			Detail:     "no ontology.yaml / ontology.yml / ontology.json files found in directory",
			DurationMS: time.Since(started).Milliseconds(),
		})
		finalizeOntologyReport(rep, started)
		return rep
	}

	rep.Metadata["files_scanned"] = len(files)
	for _, f := range files {
		rel, rErr := filepath.Rel(target, f)
		if rErr != nil {
			rel = f
		}
		sub := runOntologyFileSuite(f)
		for _, c := range sub.Checks {
			c.ID = fmt.Sprintf("%s[%s]", c.ID, filepath.ToSlash(rel))
			rep.addCheck(c)
		}
	}
	finalizeOntologyReport(rep, started)
	return rep
}

func runOntologyFileSuite(path string) *Report {
	started := time.Now()
	data, err := os.ReadFile(path)
	if err != nil {
		rep := newReport("ontology", "FDBase Open Enterprise Ontology", path)
		rep.addCheck(CheckResult{
			ID:         "ontology.read_parse",
			Category:   "ontology",
			Name:       "Read & Parse Ontology Document",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("read ontology file: %v", err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		finalizeOntologyReport(rep, started)
		return rep
	}
	return runOntologyBytesSuite(path, data)
}

func runOntologyBytesSuite(target string, data []byte) *Report {
	started := time.Now()
	rep := newReport("ontology", "FDBase Open Enterprise Ontology", target)

	// 1. Parse YAML/JSON with strict unknown-field checking.
	parseStart := time.Now()
	schema, err := extsdk.DecodeOntologyRaw(data)
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "ontology.read_parse",
			Category:   "ontology",
			Name:       "Read & Parse Ontology Document",
			Status:     StatusFail,
			Required:   true,
			Detail:     err.Error(),
			DurationMS: time.Since(parseStart).Milliseconds(),
		})
		finalizeOntologyReport(rep, started)
		return rep
	}
	rep.addCheck(CheckResult{
		ID:         "ontology.read_parse",
		Category:   "ontology",
		Name:       "Read & Parse Ontology Document",
		Status:     StatusPass,
		Required:   true,
		Detail:     fmt.Sprintf("parsed %d bytes (namespace=%q objectTypes=%d linkTypes=%d actionTypes=%d)", len(data), schema.Namespace, len(schema.ObjectTypes), len(schema.LinkTypes), len(schema.ActionTypes)),
		DurationMS: time.Since(parseStart).Milliseconds(),
	})

	// 2. SchemaVersion contract.
	svStart := time.Now()
	if schema.SchemaVersion != extsdk.OntologySchemaVersionV1 {
		rep.addCheck(CheckResult{
			ID:         "ontology.schema_version",
			Category:   "ontology",
			Name:       "Schema Version (fdbase.ontology/v1)",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("unsupported schemaVersion %q; expected %q", schema.SchemaVersion, extsdk.OntologySchemaVersionV1),
			DurationMS: time.Since(svStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "ontology.schema_version",
			Category:   "ontology",
			Name:       "Schema Version (fdbase.ontology/v1)",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("schemaVersion=%q", schema.SchemaVersion),
			DurationMS: time.Since(svStart).Milliseconds(),
		})
	}

	// 3. Full extsdk.OntologySchema.Validate() contract.
	valStart := time.Now()
	if err := schema.Validate(); err != nil {
		rep.addCheck(CheckResult{
			ID:         "ontology.sdk_validate",
			Category:   "ontology",
			Name:       "extsdk.OntologySchema.Validate()",
			Status:     StatusFail,
			Required:   true,
			Detail:     err.Error(),
			DurationMS: time.Since(valStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "ontology.sdk_validate",
			Category:   "ontology",
			Name:       "extsdk.OntologySchema.Validate()",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("ontology %q passed all Semantic/Kinetic/Dynamic validation rules", schema.Namespace),
			DurationMS: time.Since(valStart).Milliseconds(),
		})
	}

	// 4. Secret & workstation path hygiene.
	secStart := time.Now()
	secretHits := scanBytesForSecrets(filepath.Base(target), data)
	if len(secretHits) > 0 {
		summaries := make([]string, 0, len(secretHits))
		for _, h := range secretHits {
			summaries = append(summaries, fmt.Sprintf("%s@%s:%d (%s)", h.RuleID, h.File, h.Line, h.Detail))
		}
		rep.addCheck(CheckResult{
			ID:         "ontology.secret_hygiene",
			Category:   "security",
			Name:       "Zero Plaintext Secrets / Host Path Leaks",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("detected %d secret/leak finding(s): %s", len(secretHits), strings.Join(summaries, "; ")),
			DurationMS: time.Since(secStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "ontology.secret_hygiene",
			Category:   "security",
			Name:       "Zero Plaintext Secrets / Host Path Leaks",
			Status:     StatusPass,
			Required:   true,
			Detail:     "no plaintext secrets or leaked host paths detected",
			DurationMS: time.Since(secStart).Milliseconds(),
		})
	}

	// 5. Wire-provider static contract verification (when any objectType uses kind: wire_provider).
	wpStart := time.Now()
	var wpCount int
	var wpErrors []string
	for _, obj := range schema.ObjectTypes {
		if obj.Backing.Kind != extsdk.BackingKindWireProvider {
			continue
		}
		wpCount++
		if strings.TrimSpace(obj.Backing.ResolvedPluginSlug()) == "" {
			wpErrors = append(wpErrors, fmt.Sprintf("objectType %q missing wire_provider pluginSlug/plugin", obj.ID))
		}
		if strings.TrimSpace(obj.Backing.ResolvedResourceType()) == "" {
			wpErrors = append(wpErrors, fmt.Sprintf("objectType %q missing wire_provider resourceType/resourceKind", obj.ID))
		}
		if strings.TrimSpace(obj.PrimaryKey) == "" {
			wpErrors = append(wpErrors, fmt.Sprintf("objectType %q wire_provider requires primaryKey", obj.ID))
		}
	}
	if wpCount > 0 {
		if len(wpErrors) > 0 {
			rep.addCheck(CheckResult{
				ID:         "ontology.wire_provider_contract",
				Category:   "ontology",
				Name:       "Wire Provider Backing Contract (pluginSlug + resourceType + primaryKey)",
				Status:     StatusFail,
				Required:   true,
				Detail:     strings.Join(wpErrors, "; "),
				DurationMS: time.Since(wpStart).Milliseconds(),
			})
		} else {
			rep.addCheck(CheckResult{
				ID:         "ontology.wire_provider_contract",
				Category:   "ontology",
				Name:       "Wire Provider Backing Contract (pluginSlug + resourceType + primaryKey)",
				Status:     StatusPass,
				Required:   true,
				Detail:     fmt.Sprintf("verified %d wire_provider objectType(s) with valid pluginSlug, resourceType, and primaryKey", wpCount),
				DurationMS: time.Since(wpStart).Milliseconds(),
			})
		}
	}

	// 6. Gold-tier hygiene checks (non-blocking warnings -> Silver if any missing).
	goldStart := time.Now()
	var goldWarnings []string
	for _, obj := range schema.ObjectTypes {
		if strings.TrimSpace(obj.DisplayName["en"]) == "" || strings.TrimSpace(obj.DisplayName["zh-CN"]) == "" {
			goldWarnings = append(goldWarnings, fmt.Sprintf("objectType %q missing bilingual displayName (en + zh-CN)", obj.ID))
		}
		if obj.Backing.Kind == extsdk.BackingKindNativeTable {
			for _, prop := range obj.Properties {
				if !extsdk.IsValidFieldKey(prop.Key) {
					goldWarnings = append(goldWarnings, fmt.Sprintf("native_table objectType %q property %q should use immutable fld_* key", obj.ID, prop.Key))
				}
			}
		}
		masked := make(map[string]bool)
		if obj.Policies != nil {
			for _, pm := range obj.Policies.PropertyMasks {
				masked[pm.Property] = true
			}
		}
		for _, prop := range obj.Properties {
			if (prop.Sensitivity == extsdk.SensitivityRestricted || prop.Sensitivity == extsdk.SensitivityConfidential) && !masked[prop.Key] {
				goldWarnings = append(goldWarnings, fmt.Sprintf("objectType %q sensitive property %q (%s) has no PSP propertyMasks rule", obj.ID, prop.Key, prop.Sensitivity))
			}
		}
	}
	for _, act := range schema.ActionTypes {
		if (act.RiskLevel == extsdk.RiskL2 || act.RiskLevel == extsdk.RiskL3) &&
			(act.HITL == nil || (!act.HITL.AlwaysRequire && strings.TrimSpace(act.HITL.RequireApprovalWhen) == "")) {
			goldWarnings = append(goldWarnings, fmt.Sprintf("high-risk actionType %q (%s) should define hitl approval guard", act.ID, act.RiskLevel))
		}
	}
	if len(goldWarnings) > 0 {
		rep.addCheck(CheckResult{
			ID:         "ontology.gold_hygiene",
			Category:   "quality",
			Name:       "Gold Hygiene (Bilingual i18n, fld_* Stability, PSP & HITL Coverage)",
			Status:     StatusWarn,
			Required:   false,
			Detail:     strings.Join(goldWarnings, "; "),
			DurationMS: time.Since(goldStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "ontology.gold_hygiene",
			Category:   "quality",
			Name:       "Gold Hygiene (Bilingual i18n, fld_* Stability, PSP & HITL Coverage)",
			Status:     StatusPass,
			Required:   false,
			Detail:     "bilingual displayNames, immutable fld_* keys, PSP masks, and high-risk HITL guards verified",
			DurationMS: time.Since(goldStart).Milliseconds(),
		})
	}

	rep.Metadata["namespace"] = schema.Namespace
	rep.Metadata["object_types"] = len(schema.ObjectTypes)
	rep.Metadata["link_types"] = len(schema.LinkTypes)
	rep.Metadata["action_types"] = len(schema.ActionTypes)
	finalizeOntologyReport(rep, started)
	return rep
}

func finalizeOntologyReport(r *Report, started time.Time) {
	r.DurationMS = time.Since(started).Milliseconds()
	r.computeSummary()
	switch {
	case r.Summary.Failed > 0:
		r.Passed = false
		r.Certification = TierFail
		r.Badge = "FDBase Ontology Certified (Fail)"
	case r.Summary.Warned > 0:
		r.Passed = true
		r.Certification = TierSilver
		r.Badge = "FDBase Ontology Certified (Silver)"
	default:
		r.Passed = true
		r.Certification = TierGold
		r.Badge = "FDBase Ontology Certified (Gold)"
	}
}
