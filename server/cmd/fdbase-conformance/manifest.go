package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
	return runManifestBytesSuite(path, data)
}

func runManifestBytesSuite(target string, data []byte) *Report {
	started := time.Now()
	rep := newReport("manifest", "Works with FDBase", target)

	// 1. JSON syntax & structure check.
	parseStart := time.Now()
	var rawManifest extsdk.Manifest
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

	// 2. SchemaVersion contract (supports both canonical fdbase.ext/v2 and legacy fdbase.ext/v1).
	svStart := time.Now()
	isV2 := rawManifest.SchemaVersion == extsdk.SchemaVersionV2
	isV1 := rawManifest.SchemaVersion == extsdk.SchemaVersionV1
	if !isV1 && !isV2 {
		rep.addCheck(CheckResult{
			ID:         "manifest.schema_version",
			Category:   "manifest",
			Name:       "Schema Version (fdbase.ext/v2 or fdbase.ext/v1)",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("unsupported schemaVersion %q; expected %q or %q", rawManifest.SchemaVersion, extsdk.SchemaVersionV2, extsdk.SchemaVersionV1),
			DurationMS: time.Since(svStart).Milliseconds(),
		})
	} else {
		rep.addCheck(CheckResult{
			ID:         "manifest.schema_version",
			Category:   "manifest",
			Name:       "Schema Version (fdbase.ext/v2 or fdbase.ext/v1)",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("schemaVersion=%q", rawManifest.SchemaVersion),
			DurationMS: time.Since(svStart).Milliseconds(),
		})
	}

	// 3. Canonical extsdk.ParseManifestV2 / extsdk.ParseManifest + Validate().
	sdkStart := time.Now()
	var parsedV2 *extsdk.ManifestV2
	var parsedV1 *extsdk.Manifest
	if isV2 {
		var parseErr error
		parsedV2, parseErr = extsdk.ParseManifestV2(data)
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
			parsedV1 = parsedV2.ToManifestV1()
		}
	} else {
		var parseErr error
		parsedV1, parseErr = extsdk.ParseManifest(data)
		if parseErr != nil {
			rep.addCheck(CheckResult{
				ID:         "manifest.sdk_validate",
				Category:   "manifest",
				Name:       "extsdk.ParseManifest & Validate()",
				Status:     StatusFail,
				Required:   true,
				Detail:     parseErr.Error(),
				DurationMS: time.Since(sdkStart).Milliseconds(),
			})
		} else {
			rep.addCheck(CheckResult{
				ID:         "manifest.sdk_validate",
				Category:   "manifest",
				Name:       "extsdk.ParseManifest & Validate()",
				Status:     StatusPass,
				Required:   true,
				Detail:     fmt.Sprintf("manifest %q (%s@%s) passed extsdk.Manifest.Validate()", parsedV1.ID, parsedV1.Slug, parsedV1.Version),
				DurationMS: time.Since(sdkStart).Milliseconds(),
			})
		}
	}

	m := &rawManifest
	if parsedV1 != nil {
		m = parsedV1
	}
	var slotNames []string
	if isV2 {
		var rawV2 extsdk.ManifestV2
		if parsedV2 != nil {
			rawV2 = *parsedV2
		} else {
			_ = json.Unmarshal(data, &rawV2)
		}
		slotNames = append([]string(nil), rawV2.Provides...)
		for _, u := range rawV2.UISlots {
			slotNames = append(slotNames, "ui:"+u.Slot)
		}
		rep.Metadata["schema_version"] = extsdk.SchemaVersionV2
		rep.Metadata["id"] = rawV2.ID
		rep.Metadata["slug"] = rawV2.Slug
		rep.Metadata["version"] = rawV2.Version
		rep.Metadata["tier"] = rawV2.Runtime.Tier
		rep.Metadata["license"] = rawV2.License
		rep.Metadata["slots"] = slotNames

		// 4. V2 capability & 12-slot UI contract.
		rep.addCheck(checkManifestV2Slots(&rawV2))
	} else {
		slots := m.ContributedSlots()
		slotNames = make([]string, len(slots))
		for i, s := range slots {
			slotNames[i] = string(s)
		}
		rep.Metadata["schema_version"] = extsdk.SchemaVersionV1
		rep.Metadata["id"] = m.ID
		rep.Metadata["slug"] = m.Slug
		rep.Metadata["version"] = m.Version
		rep.Metadata["tier"] = m.Runtime.Tier
		rep.Metadata["license"] = m.License
		rep.Metadata["slots"] = slotNames

		// 4. 8-slot contract (at least one slot, no duplicate contribution identifiers, safe entry paths).
		rep.addCheck(checkManifestSlots(m, slotNames))
	}

	// 5. URI Pattern security check (panels, actions, and local fdb:// traversal baseline).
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

func checkManifestSlots(m *extsdk.Manifest, slotNames []string) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.slots_contract",
		Category: "slots",
		Name:     "8 Orthogonal Slots Contract",
		Required: true,
	}

	if len(slotNames) == 0 {
		res.Status = StatusFail
		res.Detail = "extension must contribute to at least 1 of the 8 orthogonal slots (storage/source/operator/channel/harness/tool/ui/app)"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	// Check duplicate IDs / providers / drivers within slots and safe entry paths.
	seen := make(map[string]bool)
	checkDup := func(kind, id string) error {
		key := kind + ":" + id
		if seen[key] {
			return fmt.Errorf("duplicate %s identifier %q", kind, id)
		}
		seen[key] = true
		return nil
	}

	for _, st := range m.Contributes.Storages {
		if err := checkDup("storage.provider", st.Provider); err != nil {
			res.Status = StatusFail
			res.Detail = err.Error()
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}
	for _, src := range m.Contributes.Sources {
		if err := checkDup("source.provider", src.Provider); err != nil {
			res.Status = StatusFail
			res.Detail = err.Error()
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}
	for _, op := range m.Contributes.Operators {
		if err := checkDup("operator.id", op.ID); err != nil {
			res.Status = StatusFail
			res.Detail = err.Error()
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}
	for _, ch := range m.Contributes.Channels {
		if err := checkDup("channel.driver", ch.Driver); err != nil {
			res.Status = StatusFail
			res.Detail = err.Error()
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}
	for _, h := range m.Contributes.Harnesses {
		if err := checkDup("harness.engine", h.Engine); err != nil {
			res.Status = StatusFail
			res.Detail = err.Error()
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	if m.Contributes.UI != nil {
		for _, nav := range m.Contributes.UI.Nav {
			if err := checkDup("ui.nav", nav.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for _, blk := range m.Contributes.UI.Blocks {
			if err := checkDup("ui.block", blk.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			if !isSafeRelativeEntry(blk.Entry) {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.blocks[%s].entry %q is unsafe", blk.ID, blk.Entry)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for _, panel := range m.Contributes.UI.Panels {
			if err := checkDup("ui.panel", panel.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			if !isSafeRelativeEntry(panel.Entry) {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.panels[%s].entry %q is unsafe", panel.ID, panel.Entry)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for _, view := range m.Contributes.UI.Views {
			if err := checkDup("ui.view", view.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			if !isSafeRelativeEntry(view.Entry) {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.views[%s].entry %q is unsafe", view.ID, view.Entry)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for _, widget := range m.Contributes.UI.Widgets {
			if err := checkDup("ui.widget", widget.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			if !isSafeRelativeEntry(widget.Entry) {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.widgets[%s].entry %q is unsafe", widget.ID, widget.Entry)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for _, act := range m.Contributes.UI.Actions {
			if err := checkDup("ui.action", act.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for _, theme := range m.Contributes.UI.Themes {
			if err := checkDup("ui.theme", theme.ID); err != nil {
				res.Status = StatusFail
				res.Detail = err.Error()
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			if !isSafeRelativeEntry(theme.BrandFile) {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.themes[%s].brandFile %q is unsafe", theme.ID, theme.BrandFile)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("contributes %d slot(s): [%s]", len(slotNames), strings.Join(slotNames, ", "))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkManifestV2Slots(m *extsdk.ManifestV2) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.slots_contract",
		Category: "slots",
		Name:     "ManifestV2 Capabilities & 12-Slot UI Contract",
		Required: true,
	}
	if len(m.Provides) == 0 && len(m.UISlots) == 0 {
		res.Status = StatusFail
		res.Detail = "ManifestV2 must declare at least one capability in provides or at least one uiSlots contribution"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	seenIDs := make(map[string]bool, len(m.UISlots))
	for i, sl := range m.UISlots {
		if !extsdk.IsStandardUISlot(sl.Slot) {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("uiSlots[%d] (%s): non-standard UI slot %q", i, sl.ID, sl.Slot)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		if seenIDs[sl.ID] {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("uiSlots[%d]: duplicate ui slot identifier %q", i, sl.ID)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		seenIDs[sl.ID] = true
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

func isSafeRelativeEntry(entry string) bool {
	if entry == "" {
		return true
	}
	return isSafeRelativeEntryStrict(entry)
}

func checkManifestURIPatterns(m *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.uri_patterns",
		Category: "security",
		Name:     "fdb:// URI Pattern Safety",
		Required: true,
	}

	checked := 0
	if m.Contributes.UI != nil {
		for i, panel := range m.Contributes.UI.Panels {
			checked++
			if err := extsdk.ValidateURIPattern(panel.URIPattern); err != nil {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.panels[%d].uriPattern invalid: %v", i, err)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
		}
		for i, act := range m.Contributes.UI.Actions {
			checked++
			if err := extsdk.ValidateURIPattern(act.Target); err != nil {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui.actions[%d].target invalid: %v", i, err)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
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

func checkManifestLicenseBoundary(m *extsdk.Manifest) CheckResult {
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
		for i, ch := range m.Contributes.Channels {
			if ch.Unofficial {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("channels[%d] (%s): unofficial channel must be physically isolated in sidecar/container tier", i, ch.Driver)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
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

func checkManifestChannelTokenLimit(m *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "manifest.channel_token_limit",
		Category: "protocol",
		Name:     "Channel <=32B Callback Token Contract",
		Required: true,
	}

	for i, ch := range m.Contributes.Channels {
		if ch.MaxCallbackTokenBytes < 0 || ch.MaxCallbackTokenBytes > extsdk.MaxCallbackTokenBytes {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("channels[%d] (%s): maxCallbackTokenBytes=%d exceeds %d-byte protocol limit",
				i, ch.Driver, ch.MaxCallbackTokenBytes, extsdk.MaxCallbackTokenBytes)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	// Verify AbstractCardIR contract invariant and Reverse WS JSON-RPC 2.0 contract when applicable.
	cardCheck := runCardIRContractCheck()
	if cardCheck.Status != StatusPass {
		res.Status = StatusFail
		res.Detail = cardCheck.Detail
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	if m.Runtime.Transport == extsdk.TransportReverseWS && len(m.Contributes.Channels) > 0 {
		rpcCheck := runReverseWSJSONRPCContractCheck()
		if rpcCheck.Status != StatusPass {
			res.Status = StatusFail
			res.Detail = rpcCheck.Detail
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
	}

	res.Status = StatusPass
	if len(m.Contributes.Channels) == 0 {
		res.Detail = fmt.Sprintf("no channels declared; AbstractCardIR <=%dB invariant verified", extsdk.MaxCallbackTokenBytes)
	} else {
		res.Detail = fmt.Sprintf("%d channel(s) satisfy <=%dB callback token limit", len(m.Contributes.Channels), extsdk.MaxCallbackTokenBytes)
	}
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func checkGoldBilingualI18n(m *extsdk.Manifest) CheckResult {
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

func checkGoldOperationalReadiness(m *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "gold.operational_readiness",
		Category: "certification",
		Name:     "Least-Privilege Permissions & Runtime Healthcheck",
		Required: false,
	}

	var warnings []string
	if m.Runtime.Tier != extsdk.TierDeclarative {
		if strings.TrimSpace(m.Permissions.RequiredRole) == "" && len(m.Permissions.Scopes) == 0 {
			warnings = append(warnings, "declare permissions.requiredRole or permissions.scopes for least-privilege auditability")
		}
	}
	if (m.Runtime.Tier == extsdk.TierSidecar || m.Runtime.Tier == extsdk.TierContainer) && strings.TrimSpace(m.Runtime.Healthcheck) == "" {
		warnings = append(warnings, "sidecar/container extensions should declare runtime.healthcheck (e.g. /healthz)")
	}
	if m.Runtime.Transport == extsdk.TransportReverseWS && len(m.Contributes.Channels) > 0 {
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
	for _, ch := range m.Contributes.Channels {
		if ch.Unofficial {
			warnings = append(warnings, fmt.Sprintf("unofficial channel %q is capped at Silver certification", ch.Driver))
		}
		if (ch.SupportsButtons || ch.SupportsCards) && ch.MaxCallbackTokenBytes == 0 {
			warnings = append(warnings, fmt.Sprintf("channel %q should explicitly declare maxCallbackTokenBytes (1..%d)", ch.Driver, extsdk.MaxCallbackTokenBytes))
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

func checkGoldConfigSchemaSecrets(m *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "gold.config_schema_secrets",
		Category: "certification",
		Name:     "ConfigSchema Secret Annotation Hygiene (x-secret)",
		Required: false,
	}

	if len(m.ConfigSchema) == 0 {
		res.Status = StatusPass
		res.Detail = "no configSchema declared (zero-config extension)"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	propsRaw, ok := m.ConfigSchema["properties"].(map[string]any)
	if !ok {
		res.Status = StatusWarn
		res.Detail = "configSchema should define a JSON Schema 'properties' object for zero-frontend form generation"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	var unannotated []string
	for fieldName, defRaw := range propsRaw {
		if !looksLikeSecretField(fieldName) {
			continue
		}
		def, ok := defRaw.(map[string]any)
		if !ok {
			unannotated = append(unannotated, fieldName)
			continue
		}
		isSecret, _ := def["x-secret"].(bool)
		if !isSecret {
			unannotated = append(unannotated, fieldName)
		}
	}

	if len(unannotated) > 0 {
		res.Status = StatusWarn
		res.Detail = fmt.Sprintf("secret-like configSchema field(s) missing \"x-secret\": true: %s", strings.Join(unannotated, ", "))
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("configSchema (%d properties) properly annotates sensitive fields with x-secret", len(propsRaw))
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
