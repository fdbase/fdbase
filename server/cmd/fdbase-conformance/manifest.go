package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extconformance"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var secretHintSubstrings = []string{
	"secret",
	"token",
	"password",
	"passwd",
	"api_key",
	"apikey",
	"private_key",
	"privatekey",
	"access_key",
}

func runManifestFileSuite(path string) *Report {
	data, err := os.ReadFile(path)
	if err != nil {
		started := time.Now()
		rep := newReport("manifest", "Works with FDBase", path)
		rep.addCheck(CheckResult{
			ID:         "manifest.parse_json",
			Category:   "manifest",
			Name:       "Read & Parse fdbase-extension.json",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("read manifest file: %v", err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeManifest(started)
		return rep
	}
	rep := runManifestBytesSuite(path, data)
	// If sibling icon.svg exists beside fdbase-extension.json, enforce XSS & <=16 KiB hygiene via extconformance.
	iconPath := filepath.Join(filepath.Dir(path), "icon.svg")
	if iconBytes, rErr := os.ReadFile(iconPath); rErr == nil {
		start := time.Now()
		if vErr := extconformance.ValidateIconSVG(iconBytes); vErr != nil {
			rep.addCheck(CheckResult{
				ID:         "manifest.icon_svg",
				Category:   "security",
				Name:       "Static icon.svg Safety (XSS & <=16 KiB)",
				Status:     StatusFail,
				Required:   true,
				Detail:     vErr.Error(),
				DurationMS: time.Since(start).Milliseconds(),
			})
			rep.finalizeManifest(start)
		} else {
			rep.addCheck(CheckResult{
				ID:         "manifest.icon_svg",
				Category:   "security",
				Name:       "Static icon.svg Safety (XSS & <=16 KiB)",
				Status:     StatusPass,
				Required:   true,
				Detail:     fmt.Sprintf("icon.svg verified clean (%d bytes)", len(iconBytes)),
				DurationMS: time.Since(start).Milliseconds(),
			})
		}
	}
	return rep
}

func runManifestBytesSuite(target string, data []byte) *Report {
	started := time.Now()
	rep := newReport("manifest", "Works with FDBase", target)

	// 1. JSON syntax & structure check.
	parseStart := time.Now()
	var rawManifest extsdk.ManifestV2
	if len(strings.TrimSpace(string(data))) == 0 {
		rep.addCheck(CheckResult{
			ID:         "manifest.parse_json",
			Category:   "manifest",
			Name:       "Read & Parse fdbase-extension.json",
			Status:     StatusFail,
			Required:   true,
			Detail:     "manifest file is empty",
			DurationMS: time.Since(parseStart).Milliseconds(),
		})
		rep.finalizeManifest(started)
		return rep
	}
	if err := json.Unmarshal(data, &rawManifest); err != nil {
		rep.addCheck(CheckResult{
			ID:         "manifest.parse_json",
			Category:   "manifest",
			Name:       "Read & Parse fdbase-extension.json",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("invalid JSON: %v", err),
			DurationMS: time.Since(parseStart).Milliseconds(),
		})
		rep.finalizeManifest(started)
		return rep
	}
	rep.addCheck(CheckResult{
		ID:         "manifest.parse_json",
		Category:   "manifest",
		Name:       "Read & Parse fdbase-extension.json",
		Status:     StatusPass,
		Required:   true,
		Detail:     fmt.Sprintf("parsed %d bytes JSON (id=%q slug=%q version=%q)", len(data), rawManifest.ID, rawManifest.Slug, rawManifest.Version),
		DurationMS: time.Since(parseStart).Milliseconds(),
	})

	// 2. SchemaVersion contract (canonical fdbase.ext/v2).
	svStart := time.Now()
	if rawManifest.SchemaVersion != extsdk.SchemaVersionV2 {
		rep.addCheck(CheckResult{
			ID:         "manifest.schema_version",
			Category:   "manifest",
			Name:       "Schema Version (fdbase.ext/v2)",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("unsupported schemaVersion %q; expected %q", rawManifest.SchemaVersion, extsdk.SchemaVersionV2),
			DurationMS: time.Since(svStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "manifest.schema_version",
			Category:   "manifest",
			Name:       "Schema Version (fdbase.ext/v2)",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("schemaVersion=%q", rawManifest.SchemaVersion),
			DurationMS: time.Since(svStart).Milliseconds(),
		})
	}

	// 3. Canonical extsdk.ParseManifestV2 + Validate().
	sdkStart := time.Now()
	parsedV2, parseErr := extsdk.ParseManifestV2(data)
	if parseErr != nil {
		rep.addCheck(CheckResult{
			ID:         "manifest.sdk_validate",
			Category:   "manifest",
			Name:       "extsdk.ParseManifestV2 & Validate()",
			Status:     StatusFail,
			Required:   true,
			Detail:     parseErr.Error(),
			DurationMS: time.Since(sdkStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "manifest.sdk_validate",
			Category:   "manifest",
			Name:       "extsdk.ParseManifestV2 & Validate()",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("manifest %q (%s@%s) passed extsdk.ManifestV2.Validate()", parsedV2.ID, parsedV2.Slug, parsedV2.Version),
			DurationMS: time.Since(sdkStart).Milliseconds(),
		})
	}

	m := &rawManifest
	if parsedV2 != nil {
		m = parsedV2
	}
	slotNames := append([]string(nil), m.Provides...)
	for _, u := range m.UISlots {
		slotNames = append(slotNames, "ui:"+u.Slot)
	}
	rep.Metadata["schema_version"] = extsdk.SchemaVersionV2
	rep.Metadata["id"] = m.ID
	rep.Metadata["slug"] = m.Slug
	rep.Metadata["version"] = m.Version
	rep.Metadata["tier"] = m.Runtime.Tier
	rep.Metadata["license"] = m.License
	rep.Metadata["slots"] = slotNames

	// 4. V2 capability & 12-slot UI contract (delegated to pkg/extconformance).
	rep.addCheck(checkManifestV2Slots(m))

	// 4b. Universal egressDomains SSRF / wildcard / IP / localhost / IMDS check for ALL plugins.
	rep.addCheck(checkManifestEgressDomains(m))

	// 5. URI Pattern security check (uiSlots uriPattern and local fdb:// traversal baseline).
	rep.addCheck(checkManifestURIPatterns(m))

	// 6. License & runtime tier boundary check.
	rep.addCheck(checkManifestLicenseBoundary(m))

	// 7. Channel <=32B callback token & AbstractCardIR contract check.
	rep.addCheck(checkManifestChannelTokenLimit(m))

	// --- Gold-tier certification criteria (warnings yield Silver instead of Gold) ---

	// 8. Bilingual i18n excellence (en + zh-CN name + description).
	rep.addCheck(checkGoldBilingualI18n(m))

	// 9. Least-privilege permissions, sidecar/container healthcheck, & official channel declaration.
	rep.addCheck(checkGoldOperationalReadiness(m))

	// 10. Zero-frontend configSchema & x-secret hygiene.
	rep.addCheck(checkGoldConfigSchemaSecrets(m))

	rep.finalizeManifest(started)
	return rep
}

func hasChannelCapability(m *extsdk.ManifestV2) bool {
	if m == nil {
		return false
	}
	for _, p := range m.Provides {
		lp := strings.ToLower(strings.TrimSpace(p))
		if lp == "channel" || strings.HasPrefix(lp, "channel:") || strings.HasPrefix(lp, "channel.") {
			return true
		}
	}
	return false
}

func checkManifestV2Slots(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.slots_contract",
		Category: "slots",
		Name:     "ManifestV2 Capabilities & 12-Slot UI Contract",
		Required: true,
	}
	if errs := extconformance.ValidateV2CapabilitiesAndStorage(m); len(errs) > 0 {
		res.Status = StatusFail
		res.Detail = strings.Join(errs, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	if errs := extconformance.ValidateUISlotsAndAppsNavKey(m); len(errs) > 0 {
		res.Status = StatusFail
		res.Detail = strings.Join(errs, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	for i, sl := range m.UISlots {
		if strings.TrimSpace(sl.Entry) != "" && !isSafeFitoutEntryURL(sl.Entry) {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("uiSlots[%d] (%s): unsafe entry %q", i, sl.ID, sl.Entry)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("provides=%d capability token(s), uiSlots=%d within 12-slot contract", len(m.Provides), len(m.UISlots))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkManifestEgressDomains(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.egress_domains",
		Category: "security",
		Name:     "Universal egressDomains SSRF & Wildcard Guard",
		Required: true,
	}
	if errs := extconformance.ValidateEgressDomains(m.Permissions.EgressDomains); len(errs) > 0 {
		res.Status = StatusFail
		res.Detail = strings.Join(errs, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d egressDomain(s) verified safe via pkg/extconformance", len(m.Permissions.EgressDomains))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func isSafeRelativeEntry(entry string) bool {
	if entry == "" {
		return true
	}
	return isSafeRelativeEntryStrict(entry)
}

func checkManifestURIPatterns(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.uri_patterns",
		Category: "security",
		Name:     "fdb:// URI Pattern Safety",
		Required: true,
	}

	checked := 0
	for i, sl := range m.UISlots {
		if strings.TrimSpace(sl.URIPattern) == "" {
			continue
		}
		checked++
		if err := extsdk.ValidateURIPattern(sl.URIPattern); err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("uiSlots[%d].uriPattern invalid: %v", i, err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	// Verify baseline fdb:// traversal rejection in SDK.
	if _, err := extsdk.ParseURI("fdb://sales/vfs/file/../../etc/passwd"); err == nil {
		res.Status = StatusFail
		res.Detail = "SDK URI parser failed to reject path traversal baseline"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	if checked == 0 {
		res.Detail = "no custom URI patterns declared; fdb:// traversal baseline verified"
	} else {
		res.Detail = fmt.Sprintf("%d fdb:// URI pattern(s) validated against traversal and injection", checked)
	}
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkManifestLicenseBoundary(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.license_boundary",
		Category: "compliance",
		Name:     "License & Execution Tier Boundary",
		Required: true,
	}

	lic := strings.TrimSpace(m.License)
	if lic == "" {
		res.Status = StatusFail
		res.Detail = "license is required"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if m.Runtime.Tier == extsdk.TierInProcess {
		allowed := map[string]bool{
			"Apache-2.0":   true,
			"MIT":          true,
			"BSD-2-Clause": true,
			"BSD-3-Clause": true,
			"ISC":          true,
			"MPL-2.0":      true,
		}
		if !allowed[lic] {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("in_process tier forbids non-permissive license %q (must use sidecar or container isolation)", lic)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	if m.Storage != nil && m.Storage.PGIsolation == extsdk.IsolationAppSchema {
		if !strings.HasPrefix(m.Storage.SchemaName, "app_") {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("app_schema isolation requires schemaName prefixed with 'app_', got %q", m.Storage.SchemaName)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("license=%q compliant with runtime.tier=%q", lic, m.Runtime.Tier)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkManifestChannelTokenLimit(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.channel_token_limit",
		Category: "protocol",
		Name:     "Channel <=32B Callback Token Contract",
		Required: true,
	}

	// Verify AbstractCardIR contract invariant and Reverse WS JSON-RPC 2.0 contract when applicable.
	cardCheck := runCardIRContractCheck()
	if cardCheck.Status != StatusPass {
		res.Status = StatusFail
		res.Detail = cardCheck.Detail
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	isChannel := hasChannelCapability(m)
	if m.Runtime.Transport == extsdk.TransportReverseWS && isChannel {
		rpcCheck := runReverseWSJSONRPCContractCheck()
		if rpcCheck.Status != StatusPass {
			res.Status = StatusFail
			res.Detail = rpcCheck.Detail
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	res.Status = StatusPass
	if !isChannel {
		res.Detail = fmt.Sprintf("no channels declared; AbstractCardIR <=%dB invariant verified", extsdk.MaxCallbackTokenBytes)
	} else {
		res.Detail = fmt.Sprintf("channel extension satisfies AbstractCardIR <=%dB callback token contract", extsdk.MaxCallbackTokenBytes)
	}
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkGoldBilingualI18n(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "gold.bilingual_i18n",
		Category: "certification",
		Name:     "Bilingual Metadata (en + zh-CN Name & Description)",
		Required: false,
	}

	hasEn, hasZh := hasBilingualEntries(m.Name)
	descHasEn, descHasZh := hasBilingualEntries(m.Description)

	var gaps []string
	if !hasEn || !hasZh {
		gaps = append(gaps, "name should provide both en and zh-CN locales")
	}
	if !descHasEn && !descHasZh {
		gaps = append(gaps, "description should provide localized summary")
	}

	if len(gaps) > 0 {
		res.Status = StatusWarn
		res.Detail = strings.Join(gaps, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = "bilingual en + zh-CN name and localized description present"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func hasBilingualEntries(vals map[string]string) (hasEn, hasZh bool) {
	for k, v := range vals {
		if strings.TrimSpace(v) == "" {
			continue
		}
		lower := strings.ToLower(strings.TrimSpace(k))
		if lower == "en" || strings.HasPrefix(lower, "en-") {
			hasEn = true
		}
		if lower == "zh-cn" || lower == "zh" || strings.HasPrefix(lower, "zh-") {
			hasZh = true
		}
	}
	return hasEn, hasZh
}

func checkGoldOperationalReadiness(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "gold.operational_readiness",
		Category: "certification",
		Name:     "Least-Privilege Permissions & Runtime Healthcheck",
		Required: false,
	}

	var warnings []string
	if m.Runtime.Tier != extsdk.TierDeclarative {
		if strings.TrimSpace(m.Permissions.RequiredRole) == "" && len(m.Permissions.Scopes) == 0 && len(m.DeclaredScopes) == 0 {
			warnings = append(warnings, "declare permissions.requiredRole or permissions.scopes for least-privilege auditability")
		}
	}
	if (m.Runtime.Tier == extsdk.TierSidecar || m.Runtime.Tier == extsdk.TierContainer) && strings.TrimSpace(m.Runtime.Healthcheck) == "" {
		warnings = append(warnings, "sidecar/container extensions should declare runtime.healthcheck (e.g. /healthz)")
	}
	if m.Runtime.Transport == extsdk.TransportReverseWS && hasChannelCapability(m) {
		ep := strings.TrimSpace(m.Runtime.Endpoint)
		expectedSuffix := "/api/v1/ext/channels/" + m.Slug + "/ws"
		switch {
		case ep == "":
			warnings = append(warnings, fmt.Sprintf("reverse_ws channel plugin should declare runtime.endpoint targeting %s", expectedSuffix))
		case strings.Contains(ep, "/api/v1/channels/plugins/"):
			warnings = append(warnings, fmt.Sprintf("runtime.endpoint %q uses legacy path; migrate to unified %s", ep, expectedSuffix))
		case !strings.HasSuffix(ep, expectedSuffix):
			warnings = append(warnings, fmt.Sprintf("reverse_ws channel endpoint %q should end with %s", ep, expectedSuffix))
		}
	}

	if len(warnings) > 0 {
		res.Status = StatusWarn
		res.Detail = strings.Join(warnings, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = "permissions envelope and runtime operational metadata satisfy Gold standard"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkGoldConfigSchemaSecrets(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "gold.config_schema_secrets",
		Category: "security",
		Name:     "Recursive ConfigSchema Secret Annotation (x-secret)",
		Required: true,
	}

	if len(m.ConfigSchema) == 0 {
		res.Status = StatusPass
		res.Detail = "no configSchema declared (zero-config extension)"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if errs := extconformance.ValidateConfigSchemaSecrets(m.ConfigSchema); len(errs) > 0 {
		res.Status = StatusFail
		res.Detail = strings.Join(errs, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	propsRaw, ok := m.ConfigSchema["properties"].(map[string]any)
	if !ok {
		res.Required = false
		res.Status = StatusWarn
		res.Detail = "configSchema should define a JSON Schema 'properties' object for zero-frontend form generation"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("configSchema (%d top-level properties) recursively verified x-secret compliance", len(propsRaw))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func looksLikeSecretField(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, hint := range secretHintSubstrings {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}
