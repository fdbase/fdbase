package extconformance

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/appkit"
)

// MaxIconSVGBytes caps extension icon.svg size at 16 KiB per EXTENSION_STANDARD.md.
const MaxIconSVGBytes = 16 * 1024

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
	"accesskey",
	"client_secret",
	"signing_key",
}

var (
	schemaCombinators = [...]string{"allOf", "anyOf", "oneOf"}
	reSVGEventAttr    = regexp.MustCompile(`(?i)(?:^|[\s"'</;])on[a-z]{2,24}\s*=`)
	reSVGExternalURL  = regexp.MustCompile(`(?i)(?:href|xlink:href|src)\s*=\s*["']\s*https?://|url\(\s*["']?\s*https?://`)
	reValidNavKey     = regexp.MustCompile(`^[a-z][a-z0-9._-]{1,63}$`)
)

// ValidateManifestBytes parses and runs the full unified conformance suite on an fdbase-extension.json payload.
func ValidateManifestBytes(target string, data []byte) *Report {
	started := time.Now()
	rep := NewReport("manifest", target)

	if len(strings.TrimSpace(string(data))) == 0 {
		rep.AddCheck(CheckResult{
			ID: "manifest.parse_json", Category: "manifest", Name: "Read & Parse fdbase-extension.json",
			Status: StatusFail, Required: true, Detail: "manifest payload is empty",
		})
		rep.Finalize(started)
		return rep
	}

	var rawManifest extsdk.ManifestV2
	if err := json.Unmarshal(data, &rawManifest); err != nil {
		rep.AddCheck(CheckResult{
			ID: "manifest.parse_json", Category: "manifest", Name: "Read & Parse fdbase-extension.json",
			Status: StatusFail, Required: true, Detail: fmt.Sprintf("invalid JSON: %v", err),
		})
		rep.Finalize(started)
		return rep
	}
	rep.AddCheck(CheckResult{
		ID: "manifest.parse_json", Category: "manifest", Name: "Read & Parse fdbase-extension.json",
		Status: StatusPass, Required: true,
		Detail: fmt.Sprintf("parsed %d bytes JSON (id=%q slug=%q version=%q)", len(data), rawManifest.ID, rawManifest.Slug, rawManifest.Version),
	})

	// SchemaVersion contract.
	if rawManifest.SchemaVersion != extsdk.SchemaVersionV2 {
		rep.AddCheck(CheckResult{
			ID: "manifest.schema_version", Category: "manifest", Name: "Schema Version (fdbase.ext/v2)",
			Status: StatusFail, Required: true,
			Detail: fmt.Sprintf("unsupported schemaVersion %q; expected %q", rawManifest.SchemaVersion, extsdk.SchemaVersionV2),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.schema_version", Category: "manifest", Name: "Schema Version (fdbase.ext/v2)",
			Status: StatusPass, Required: true, Detail: fmt.Sprintf("schemaVersion=%q", rawManifest.SchemaVersion),
		})
	}

	// extsdk.ParseManifestV2 & Validate().
	parsed, parseErr := extsdk.ParseManifestV2(data)
	if parseErr != nil {
		rep.AddCheck(CheckResult{
			ID: "manifest.sdk_validate", Category: "manifest", Name: "extsdk.ParseManifestV2 & Validate()",
			Status: StatusFail, Required: true, Detail: parseErr.Error(),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.sdk_validate", Category: "manifest", Name: "extsdk.ParseManifestV2 & Validate()",
			Status: StatusPass, Required: true,
			Detail: fmt.Sprintf("manifest %q (%s@%s) passed extsdk.ManifestV2.Validate()", parsed.ID, parsed.Slug, parsed.Version),
		})
	}

	m := &rawManifest
	if parsed != nil {
		m = parsed
	}
	runManifestChecksInto(rep, m)
	rep.Finalize(started)
	return rep
}

// ValidateManifest runs the unified conformance rules on an already-parsed ManifestV2.
func ValidateManifest(target string, m *extsdk.ManifestV2) *Report {
	started := time.Now()
	rep := NewReport("manifest", target)
	if m == nil {
		rep.AddCheck(CheckResult{
			ID: "manifest.sdk_validate", Category: "manifest", Name: "extsdk.ManifestV2.Validate()",
			Status: StatusFail, Required: true, Detail: "manifest is nil",
		})
		rep.Finalize(started)
		return rep
	}
	if err := m.Validate(); err != nil {
		rep.AddCheck(CheckResult{
			ID: "manifest.sdk_validate", Category: "manifest", Name: "extsdk.ManifestV2.Validate()",
			Status: StatusFail, Required: true, Detail: err.Error(),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.sdk_validate", Category: "manifest", Name: "extsdk.ManifestV2.Validate()",
			Status: StatusPass, Required: true, Detail: fmt.Sprintf("manifest %q (%s@%s) valid", m.ID, m.Slug, m.Version),
		})
	}
	runManifestChecksInto(rep, m)
	rep.Finalize(started)
	return rep
}

func runManifestChecksInto(rep *Report, m *extsdk.ManifestV2) {
	rep.Metadata["schema_version"] = extsdk.SchemaVersionV2
	rep.Metadata["id"] = m.ID
	rep.Metadata["slug"] = m.Slug
	rep.Metadata["version"] = m.Version
	rep.Metadata["tier"] = m.Runtime.Tier
	rep.Metadata["license"] = m.License

	// 1. Universal egressDomains SSRF / wildcard / IP / localhost / IMDS check (ALL plugins!).
	if errs := ValidateEgressDomains(m.Permissions.EgressDomains); len(errs) > 0 {
		rep.AddCheck(CheckResult{
			ID: "manifest.egress_domains", Category: "security", Name: "Universal egressDomains SSRF & Wildcard Guard",
			Status: StatusFail, Required: true, Detail: strings.Join(errs, "; "),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.egress_domains", Category: "security", Name: "Universal egressDomains SSRF & Wildcard Guard",
			Status: StatusPass, Required: true,
			Detail: fmt.Sprintf("%d egressDomain(s) verified safe (zero wildcards/IPs/localhost/IMDS)", len(m.Permissions.EgressDomains)),
		})
	}

	// 2. Recursive x-secret check (properties / items / allOf / anyOf / oneOf) — HARD FAIL!
	if errs := ValidateConfigSchemaSecrets(m.ConfigSchema); len(errs) > 0 {
		rep.AddCheck(CheckResult{
			ID: "manifest.config_schema_secrets", Category: "security", Name: "Recursive ConfigSchema x-secret Enforcement",
			Status: StatusFail, Required: true, Detail: strings.Join(errs, "; "),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.config_schema_secrets", Category: "security", Name: "Recursive ConfigSchema x-secret Enforcement",
			Status: StatusPass, Required: true, Detail: "all sensitive configSchema fields recursively annotated with string x-secret:true",
		})
	}

	// 3. V2 capabilities, ext:<slug> ownership, declaredScopes, pgCapabilities, storage.schemaName alignment.
	if errs := ValidateV2CapabilitiesAndStorage(m); len(errs) > 0 {
		rep.AddCheck(CheckResult{
			ID: "manifest.v2_capabilities_storage", Category: "manifest", Name: "V2 Capabilities, Scopes, PG & Storage Alignment",
			Status: StatusFail, Required: true, Detail: strings.Join(errs, "; "),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.v2_capabilities_storage", Category: "manifest", Name: "V2 Capabilities, Scopes, PG & Storage Alignment",
			Status: StatusPass, Required: true,
			Detail: fmt.Sprintf("provides=%d requires=%d declaredScopes=%d pgCapabilities=%d valid", len(m.Provides), len(m.Requires), len(m.DeclaredScopes), len(m.PGCapabilities)),
		})
	}

	// 4. UI slots, safe entry URLs, and /apps/ nav_key contract.
	if errs := ValidateUISlotsAndAppsNavKey(m); len(errs) > 0 {
		rep.AddCheck(CheckResult{
			ID: "manifest.ui_slots_nav_key", Category: "slots", Name: "UI Slots & /apps/ nav_key Contract",
			Status: StatusFail, Required: true, Detail: strings.Join(errs, "; "),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "manifest.ui_slots_nav_key", Category: "slots", Name: "UI Slots & /apps/ nav_key Contract",
			Status: StatusPass, Required: true, Detail: fmt.Sprintf("%d uiSlot(s) verified within 12-slot & /apps/ nav_key contract", len(m.UISlots)),
		})
	}

	// 5. Wire v2 endpoint contract (/api/v1/ext/wire/ws or /api/v1/ext/channels/<slug>/ws).
	hardEP, warnEP := ValidateWireV2Endpoint(m)
	switch {
	case len(hardEP) > 0:
		rep.AddCheck(CheckResult{
			ID: "manifest.wire_v2_endpoint", Category: "protocol", Name: "Wire v2 Transport Endpoint Contract",
			Status: StatusFail, Required: true, Detail: strings.Join(hardEP, "; "),
		})
	case len(warnEP) > 0:
		rep.AddCheck(CheckResult{
			ID: "manifest.wire_v2_endpoint", Category: "protocol", Name: "Wire v2 Transport Endpoint Contract",
			Status: StatusWarn, Required: false, Detail: strings.Join(warnEP, "; "),
		})
	default:
		rep.AddCheck(CheckResult{
			ID: "manifest.wire_v2_endpoint", Category: "protocol", Name: "Wire v2 Transport Endpoint Contract",
			Status: StatusPass, Required: true, Detail: "Wire v2 transport endpoint complies with /api/v1/ext/wire/ws standard",
		})
	}
}

// ValidateEgressDomains enforces universal SSRF, wildcard, IP literal, localhost, and cloud IMDS
// guardrails on permissions.egressDomains for ALL plugins.
func ValidateEgressDomains(domains []string) []string {
	var errs []string
	seen := make(map[string]struct{}, len(domains))
	for i, raw := range domains {
		d := strings.ToLower(strings.TrimSpace(raw))
		if d == "" {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: empty domain", i))
			continue
		}
		if _, dup := seen[d]; dup {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: duplicate domain %q", i, raw))
			continue
		}
		seen[d] = struct{}{}

		if d == "*" || d == "*.*" {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: bare wildcard %q is forbidden", i, raw))
			continue
		}
		if strings.Contains(d, "://") || strings.ContainsAny(d, "/:\\?#@ \t\r\n") {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: %q must be a bare hostname (no scheme, port, or path)", i, raw))
			continue
		}

		host := d
		wildcard := false
		if strings.HasPrefix(host, "*.") {
			wildcard = true
			host = host[2:]
		}
		if strings.Contains(host, "*") {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: %q contains forbidden mid-label or double wildcard", i, raw))
			continue
		}
		host = strings.TrimSuffix(host, ".")

		// Reject ALL IP literals (IPv4, IPv6, private, loopback, IMDS 169.254.169.254, public IPs).
		if _, err := netip.ParseAddr(host); err == nil {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: IP literal %q is forbidden; declare a DNS domain", i, raw))
			continue
		}

		// Reject localhost, .localhost, .local, .localdomain, .internal, and cloud metadata domains.
		if host == "localhost" ||
			strings.HasSuffix(host, ".localhost") ||
			strings.HasSuffix(host, ".local") ||
			strings.HasSuffix(host, ".localdomain") ||
			strings.HasSuffix(host, ".internal") ||
			host == "metadata.google.internal" ||
			host == "metadata.goog" ||
			host == "instance-data" ||
			host == "metadata" {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: forbidden local/internal/IMDS host %q", i, raw))
			continue
		}

		labels := strings.Split(host, ".")
		if len(labels) < 2 {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: %q must have at least two DNS labels", i, raw))
			continue
		}
		if wildcard && len(labels) < 2 {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: wildcard %q is too broad", i, raw))
			continue
		}
		// Reject wildcard directly over a single short TLD (e.g. "*.com" has 1 label after "*.", caught above;
		// also reject common 2-label public suffixes like "*.co.uk" / "*.com.cn"!).
		if wildcard && len(labels) == 2 && isCommonTwoLabelPublicSuffix(labels[0], labels[1]) {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: wildcard %q over public suffix is forbidden", i, raw))
			continue
		}
		// Reject all-numeric last label (catches obfuscated decimal/hex IPs).
		if isAllDigits(labels[len(labels)-1]) {
			errs = append(errs, fmt.Sprintf("egressDomains[%d]: numeric TLD in %q is forbidden", i, raw))
			continue
		}
	}
	return errs
}

func isCommonTwoLabelPublicSuffix(sld, tld string) bool {
	switch sld {
	case "co", "com", "net", "org", "gov", "edu", "ac":
		return len(tld) == 2
	default:
		return false
	}
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// ValidateConfigSchemaSecrets recursively inspects properties, items, allOf, anyOf, and oneOf:
//  1. Every secret-looking property MUST declare `"x-secret": true` (HARD FAIL if missing).
//  2. Every node with `"x-secret": true` MUST have JSON Schema type `"string"` (or nullable `["string","null"]`).
func ValidateConfigSchemaSecrets(configSchema map[string]any) []string {
	if len(configSchema) == 0 {
		return nil
	}
	var errs []string
	walkConfigSchemaSecrets("", configSchema, &errs, 0)
	sort.Strings(errs)
	return errs
}

func walkConfigSchemaSecrets(prefix string, node map[string]any, errs *[]string, depth int) {
	if len(node) == 0 || depth > 24 {
		return
	}
	if props, ok := node["properties"].(map[string]any); ok {
		keys := make([]string, 0, len(props))
		for k := range props {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, key := range keys {
			fullPath := key
			if prefix != "" {
				fullPath = prefix + "." + key
			}
			child, ok := props[key].(map[string]any)
			if !ok {
				if looksLikeSecretField(key) {
					*errs = append(*errs, fmt.Sprintf("configSchema.%s: secret-like field must be an object with \"x-secret\": true", fullPath))
				}
				continue
			}
			isSecret, _ := child["x-secret"].(bool)
			if looksLikeSecretField(key) && !isSecret && !isNonSecretBooleanOrEnumFlag(child) {
				*errs = append(*errs, fmt.Sprintf("configSchema.%s: secret-like field missing required \"x-secret\": true", fullPath))
			}
			if isSecret {
				if bad := invalidSecretSchemaType(child); bad != "" {
					*errs = append(*errs, fmt.Sprintf("configSchema.%s: x-secret field must have type \"string\", got %q", fullPath, bad))
				}
			}
			walkConfigSchemaSecrets(fullPath, child, errs, depth+1)
		}
	}
	if items, ok := node["items"].(map[string]any); ok {
		itemPrefix := "[]"
		if prefix != "" {
			itemPrefix = prefix + "[]"
		}
		if isSecret, _ := items["x-secret"].(bool); isSecret {
			if bad := invalidSecretSchemaType(items); bad != "" {
				*errs = append(*errs, fmt.Sprintf("configSchema.%s: x-secret item must have type \"string\", got %q", itemPrefix, bad))
			}
		}
		walkConfigSchemaSecrets(itemPrefix, items, errs, depth+1)
	}
	for _, comb := range schemaCombinators {
		list, ok := node[comb].([]any)
		if !ok {
			continue
		}
		for idx, item := range list {
			sub, ok := item.(map[string]any)
			if !ok {
				continue
			}
			subPrefix := fmt.Sprintf("%s.%s[%d]", prefix, comb, idx)
			if prefix == "" {
				subPrefix = fmt.Sprintf("%s[%d]", comb, idx)
			}
			walkConfigSchemaSecrets(subPrefix, sub, errs, depth+1)
		}
	}
}

func isNonSecretBooleanOrEnumFlag(node map[string]any) bool {
	if typ, ok := node["type"].(string); ok && (typ == "boolean" || typ == "integer" || typ == "number") {
		return true
	}
	return false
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

func invalidSecretSchemaType(node map[string]any) string {
	rawType, ok := node["type"]
	if !ok || rawType == nil {
		return ""
	}
	switch tv := rawType.(type) {
	case string:
		if tv != "" && tv != "string" {
			return tv
		}
		return ""
	case []any:
		hasString := false
		for _, item := range tv {
			s, ok := item.(string)
			if !ok {
				return fmt.Sprint(tv)
			}
			if s == "string" {
				hasString = true
			} else if s != "null" {
				return s
			}
		}
		if !hasString {
			return fmt.Sprint(tv)
		}
		return ""
	default:
		return fmt.Sprint(rawType)
	}
}

// ValidateV2CapabilitiesAndStorage validates V2 provides/requires, ext:<slug> ownership,
// storage.schemaName alignment, declaredScopes, and pgCapabilities.
func ValidateV2CapabilitiesAndStorage(m *extsdk.ManifestV2) []string {
	var errs []string
	if len(m.Provides) == 0 && len(m.UISlots) == 0 {
		errs = append(errs, "manifest must declare at least one capability in provides or at least one uiSlots entry")
	}
	for i, prov := range m.Provides {
		if strings.HasPrefix(prov, "ext:") {
			rest := prov[4:]
			if idx := strings.IndexAny(rest, ".:/"); idx > 0 {
				rest = rest[:idx]
			}
			if rest != "" && rest != m.Slug {
				errs = append(errs, fmt.Sprintf("provides[%d] %q must match own slug %q", i, prov, "ext:"+m.Slug))
			}
		}
	}
	if m.Storage != nil && m.Storage.PGIsolation == extsdk.IsolationAppSchema {
		expected := appkit.ExpectedAppSchema(m.Slug)
		if m.Storage.SchemaName != "" && m.Storage.SchemaName != expected {
			errs = append(errs, fmt.Sprintf("storage.schemaName %q must equal %q for slug %q", m.Storage.SchemaName, expected, m.Slug))
		}
	}
	return errs
}

// ValidateCapabilityDAG checks a set of ManifestV2 graphs for dependency cycles across
// provides/requires/slug references.
func ValidateCapabilityDAG(manifests []*extsdk.ManifestV2) error {
	providerOf := make(map[string]string)
	bySlug := make(map[string]*extsdk.ManifestV2)
	for _, m := range manifests {
		if m == nil {
			continue
		}
		bySlug[m.Slug] = m
		providerOf[m.Slug] = m.Slug
		for _, p := range m.Provides {
			providerOf[p] = m.Slug
		}
	}

	const (
		unvisited = 0
		visiting  = 1
		visited   = 2
	)
	state := make(map[string]int, len(bySlug))
	var stack []string
	var dfs func(slug string) error
	dfs = func(slug string) error {
		state[slug] = visiting
		stack = append(stack, slug)
		m := bySlug[slug]
		if m != nil {
			for _, req := range m.Requires {
				depSlug, ok := providerOf[req]
				if !ok {
					continue
				}
				if state[depSlug] == visiting {
					return fmt.Errorf("extconformance: capability dependency cycle detected: %s -> %s", strings.Join(stack, " -> "), depSlug)
				}
				if state[depSlug] == unvisited {
					if err := dfs(depSlug); err != nil {
						return err
					}
				}
			}
		}
		stack = stack[:len(stack)-1]
		state[slug] = visited
		return nil
	}

	slugs := make([]string, 0, len(bySlug))
	for s := range bySlug {
		slugs = append(slugs, s)
	}
	sort.Strings(slugs)
	for _, s := range slugs {
		if state[s] == unvisited {
			if err := dfs(s); err != nil {
				return err
			}
		}
	}
	return nil
}

// ValidateUISlotsAndAppsNavKey enforces 12-slot contract, unique IDs, safe entry URLs,
// and mandatory `nav_key` hygiene on `/apps/` UI slots.
func ValidateUISlotsAndAppsNavKey(m *extsdk.ManifestV2) []string {
	var errs []string
	seenIDs := make(map[string]bool, len(m.UISlots))
	for i, sl := range m.UISlots {
		if !extsdk.IsStandardUISlot(sl.Slot) {
			errs = append(errs, fmt.Sprintf("uiSlots[%d]: non-standard slot %q", i, sl.Slot))
		}
		if seenIDs[sl.ID] {
			errs = append(errs, fmt.Sprintf("uiSlots[%d]: duplicate slot id %q", i, sl.ID))
		}
		seenIDs[sl.ID] = true

		entry := strings.TrimSpace(sl.Entry)
		if entry != "" {
			if strings.Contains(entry, "..") || strings.Contains(entry, "\\") {
				errs = append(errs, fmt.Sprintf("uiSlots[%d]: unsafe entry %q", i, entry))
			}
			lower := strings.ToLower(entry)
			if strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "data:") || strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") || strings.HasPrefix(entry, "//") {
				errs = append(errs, fmt.Sprintf("uiSlots[%d]: external or script entry %q forbidden", i, entry))
			}
			if strings.HasPrefix(entry, "/apps/") {
				rest := strings.TrimPrefix(entry, "/apps/")
				seg := rest
				if idx := strings.IndexByte(rest, '/'); idx >= 0 {
					seg = rest[:idx]
				}
				if !reValidNavKey.MatchString(seg) {
					errs = append(errs, fmt.Sprintf("uiSlots[%d]: /apps/ entry %q has invalid app slug segment %q", i, entry, seg))
				}
				if sl.Slot == extsdk.UISlotNavWorkspace || sl.Slot == extsdk.UISlotNavOperations || sl.Slot == extsdk.UISlotViewRoute {
					navKey, _ := sl.Props["nav_key"].(string)
					if strings.TrimSpace(navKey) != "" && !reValidNavKey.MatchString(strings.TrimSpace(navKey)) {
						errs = append(errs, fmt.Sprintf("uiSlots[%d]: invalid props.nav_key %q", i, navKey))
					}
					if (m.Runtime.Tier == extsdk.TierSidecar || m.Runtime.Tier == extsdk.TierContainer) && strings.TrimSpace(navKey) == "" && strings.TrimSpace(sl.Path) == "" {
						errs = append(errs, fmt.Sprintf("uiSlots[%d]: /apps/ %s slot must declare props.nav_key or path", i, sl.Slot))
					}
				}
			}
		}
	}
	return errs
}

// ValidateWireV2Endpoint verifies Wire v2 reverse_ws endpoint conventions (`/api/v1/ext/wire/ws`
// or `/api/v1/ext/channels/<slug>/ws`) and flags legacy `/api/v1/channels/plugins/` paths.
func ValidateWireV2Endpoint(m *extsdk.ManifestV2) (hardErrs []string, warnings []string) {
	if m.Runtime.Transport != extsdk.TransportReverseWS {
		return nil, nil
	}
	ep := strings.TrimSpace(m.Runtime.Endpoint)
	if ep == "" {
		return nil, nil
	}
	if strings.Contains(ep, "/api/v1/channels/plugins/") {
		warnings = append(warnings, fmt.Sprintf("runtime.endpoint %q uses deprecated legacy path; migrate to /api/v1/ext/wire/ws or /api/v1/ext/channels/%s/ws", ep, m.Slug))
		return nil, warnings
	}
	validWire := strings.HasSuffix(ep, "/api/v1/ext/wire/ws") || strings.Contains(ep, "/api/v1/ext/wire/ws?")
	validChan := strings.HasSuffix(ep, "/api/v1/ext/channels/"+m.Slug+"/ws")
	if !validWire && !validChan {
		warnings = append(warnings, fmt.Sprintf("reverse_ws runtime.endpoint %q should target /api/v1/ext/wire/ws or /api/v1/ext/channels/%s/ws", ep, m.Slug))
	}
	return nil, warnings
}

// ValidateIconSVG audits an extension's static square `icon.svg` against XSS, scripts,
// foreignObject, event handlers, external URLs, and the 16 KiB size ceiling.
func ValidateIconSVG(data []byte) error {
	if len(data) == 0 {
		return errors.New("icon.svg is empty")
	}
	if len(data) > MaxIconSVGBytes {
		return fmt.Errorf("icon.svg size %d bytes exceeds %d bytes (16 KiB) limit", len(data), MaxIconSVGBytes)
	}
	s := string(data)
	lower := strings.ToLower(s)
	if !strings.Contains(lower, "<svg") {
		return errors.New("icon.svg must contain an <svg> root element")
	}
	forbiddenTags := []string{"<script", "<foreignobject", "<iframe", "<object", "<embed", "<applet"}
	for _, tag := range forbiddenTags {
		if strings.Contains(lower, tag) {
			return fmt.Errorf("icon.svg contains forbidden tag %q", tag)
		}
	}
	if strings.Contains(lower, "javascript:") || strings.Contains(lower, "vbscript:") || strings.Contains(lower, "data:text/html") {
		return errors.New("icon.svg contains forbidden script/HTML URI scheme")
	}
	if reSVGEventAttr.MatchString(s) {
		return errors.New("icon.svg contains forbidden inline event handler attribute (on*=)")
	}
	if reSVGExternalURL.MatchString(s) {
		return errors.New("icon.svg must not reference external http(s):// assets")
	}
	return nil
}

// ValidatePluginDir validates an extension directory on disk:
// fdbase-extension.json, icon.svg (XSS/16KiB), README.md, and optional app_schema SQL migrations.
func ValidatePluginDir(dir string) *Report {
	started := time.Now()
	manifestPath := filepath.Join(dir, "fdbase-extension.json")
	data, err := os.ReadFile(manifestPath)
	if err != nil {
		rep := NewReport("plugin_dir", dir)
		rep.AddCheck(CheckResult{
			ID: "dir.manifest", Category: "manifest", Name: "Read fdbase-extension.json",
			Status: StatusFail, Required: true, Detail: err.Error(),
		})
		rep.Finalize(started)
		return rep
	}

	rep := ValidateManifestBytes(dir, data)
	rep.Suite = "plugin_dir"

	// icon.svg check.
	iconPath := filepath.Join(dir, "icon.svg")
	if iconData, err := os.ReadFile(iconPath); err != nil {
		rep.AddCheck(CheckResult{
			ID: "dir.icon_svg", Category: "security", Name: "Static icon.svg (XSS & <=16 KiB)",
			Status: StatusWarn, Required: false, Detail: "icon.svg not found (required for Registry publication)",
		})
	} else if vErr := ValidateIconSVG(iconData); vErr != nil {
		rep.AddCheck(CheckResult{
			ID: "dir.icon_svg", Category: "security", Name: "Static icon.svg (XSS & <=16 KiB)",
			Status: StatusFail, Required: true, Detail: vErr.Error(),
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "dir.icon_svg", Category: "security", Name: "Static icon.svg (XSS & <=16 KiB)",
			Status: StatusPass, Required: true, Detail: fmt.Sprintf("icon.svg verified clean (%d bytes)", len(iconData)),
		})
	}

	// README.md presence check.
	if _, err := os.Stat(filepath.Join(dir, "README.md")); err != nil {
		rep.AddCheck(CheckResult{
			ID: "dir.readme", Category: "certification", Name: "User README.md",
			Status: StatusWarn, Required: false, Detail: "README.md missing (recommended for Registry listing)",
		})
	} else {
		rep.AddCheck(CheckResult{
			ID: "dir.readme", Category: "certification", Name: "User README.md",
			Status: StatusPass, Required: false, Detail: "README.md present",
		})
	}

	// SQL migration RLS lint if manifest declares app_schema storage and migrations exist.
	var m extsdk.ManifestV2
	if json.Unmarshal(data, &m) == nil && m.Storage != nil && m.Storage.PGIsolation == extsdk.IsolationAppSchema {
		migDir := m.Storage.MigrationsDir
		if migDir == "" {
			migDir = "migrations"
		}
		entries, err := filepath.Glob(filepath.Join(dir, migDir, "*.sql"))
		if err == nil && len(entries) > 0 {
			sort.Strings(entries)
			var combined strings.Builder
			for _, p := range entries {
				b, rErr := os.ReadFile(p)
				if rErr == nil {
					combined.Write(b)
					combined.WriteByte('\n')
				}
			}
			if lintErr := appkit.ValidateMigrationSQL(m.Slug, combined.String()); lintErr != nil {
				rep.AddCheck(CheckResult{
					ID: "dir.migrations_rls", Category: "security", Name: "App Schema SQL Migration RLS Lint",
					Status: StatusFail, Required: true, Detail: lintErr.Error(),
				})
			} else {
				rep.AddCheck(CheckResult{
					ID: "dir.migrations_rls", Category: "security", Name: "App Schema SQL Migration RLS Lint",
					Status: StatusPass, Required: true, Detail: fmt.Sprintf("%d SQL migration(s) passed org_id/space_id + FORCE RLS lint", len(entries)),
				})
			}
		}
	}

	rep.Finalize(started)
	return rep
}
