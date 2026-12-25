package fitout

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// ErrIncompatibleBundle is returned when a Fit-Out bundle fails core version or
// required capability compatibility pre-checks.
var ErrIncompatibleBundle = errors.New("fitout: bundle incompatible with host")

// MaterializedResourceSummary records idempotent materialization outcomes for one asset category.
type MaterializedResourceSummary struct {
	Created int      `json:"created"`
	Updated int      `json:"updated"`
	Reused  int      `json:"reused"`
	IDs     []string `json:"ids"`
}

func (s *MaterializedResourceSummary) normalize() {
	if s.IDs == nil {
		s.IDs = []string{}
	}
}

// MaterializeReport summarizes all real Layer 1/3 resources created, updated, or reused
// during a declarative Fit-Out installation or upgrade.
type MaterializeReport struct {
	Spaces                   MaterializedResourceSummary     `json:"spaces"`
	Tables                   MaterializedResourceSummary     `json:"tables"`
	Workflows                MaterializedResourceSummary     `json:"workflows"`
	Skills                   MaterializedResourceSummary     `json:"skills"`
	ToneBlocks               MaterializedResourceSummary     `json:"tone_blocks"`
	PendingEcosystemPackages []EcosystemPackageRequirement   `json:"pending_ecosystem_packages,omitempty"`
}

// Normalize ensures all nested ID slices are non-nil for deterministic JSON serialization.
func (r *MaterializeReport) Normalize() *MaterializeReport {
	if r == nil {
		return nil
	}
	r.Spaces.normalize()
	r.Tables.normalize()
	r.Workflows.normalize()
	r.Skills.normalize()
	r.ToneBlocks.normalize()
	return r
}

// TotalCreated returns the total number of newly created resources across all asset kinds.
func (r *MaterializeReport) TotalCreated() int {
	if r == nil {
		return 0
	}
	return r.Spaces.Created + r.Tables.Created + r.Workflows.Created + r.Skills.Created + r.ToneBlocks.Created
}

// TotalUpdated returns the total number of updated resources across all asset kinds.
func (r *MaterializeReport) TotalUpdated() int {
	if r == nil {
		return 0
	}
	return r.Spaces.Updated + r.Tables.Updated + r.Workflows.Updated + r.Skills.Updated + r.ToneBlocks.Updated
}

// TotalReused returns the total number of unchanged reused resources across all asset kinds.
func (r *MaterializeReport) TotalReused() int {
	if r == nil {
		return 0
	}
	return r.Spaces.Reused + r.Tables.Reused + r.Workflows.Reused + r.Skills.Reused + r.ToneBlocks.Reused
}

// ToMap converts MaterializeReport into a canonical JSON map suitable for JSONB persistence.
func (r *MaterializeReport) ToMap() map[string]any {
	if r == nil {
		return nil
	}
	r.Normalize()
	raw, err := json.Marshal(r)
	if err != nil {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}

func materializeReportFromAny(v any) *MaterializeReport {
	if v == nil {
		return nil
	}
	raw, err := json.Marshal(v)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var rep MaterializeReport
	if err := json.Unmarshal(raw, &rep); err != nil {
		return nil
	}
	return rep.Normalize()
}

// MaterializeRequest carries all verified context and archive payload files needed to
// materialize a declarative Fit-Out bundle into live Layer 1/3 host resources.
type MaterializeRequest struct {
	OrgID   string
	SpaceID string
	Slug    string
	Version string
	Actor   string
	Spec    Spec
	Files   map[string][]byte
}

// AssetMaterializer is the domain-agnostic Layer 2 hook implemented by Layer 3 composition
// wiring (internal/compose/fitoutwire) to materialize declarative Fit-Out assets into live
// spaces, multi-dimensional tables, workflows, skills, and Tone IR views.
type AssetMaterializer interface {
	Materialize(ctx context.Context, req MaterializeRequest) (*MaterializeReport, error)
}

// FitoutUICleaner is an optional hook that a materializer may implement to unregister
// live Tone IR UI slots when a Fit-Out bundle is uninstalled.
type FitoutUICleaner interface {
	UnregisterFitoutUI(ctx context.Context, slug string)
}

// CompatibilityInput holds the declarative version, capability, and plugin dependency requirements of a Fit-Out bundle.
type CompatibilityInput struct {
	RequiresCoreVersion  string
	RequiredCapabilities []string
	RequiresPlugins      []string
	ActivePlugins        map[string]bool
}

// CheckCompatibility enforces spec.RequiresCoreVersion against hostCoreVersion,
// spec.RequiredCapabilities against activeCapabilities, and spec.RequiresPlugins
// against activeCapabilities + req.ActivePlugins (fail-closed).
func CheckCompatibility(hostCoreVersion string, activeCapabilities map[string]bool, req CompatibilityInput) error {
	if constraint := strings.TrimSpace(req.RequiresCoreVersion); constraint != "" {
		if err := CheckCoreVersionConstraint(hostCoreVersion, constraint); err != nil {
			return fmt.Errorf("%w: %v", ErrIncompatibleBundle, err)
		}
	}
	if len(req.RequiredCapabilities) > 0 {
		var missing []string
		for _, rawCap := range req.RequiredCapabilities {
			capName := strings.TrimSpace(rawCap)
			if capName == "" {
				continue
			}
			if !hasActiveCapability(activeCapabilities, capName) {
				missing = append(missing, capName)
			}
		}
		if len(missing) > 0 {
			return fmt.Errorf("%w: missing required capabilities [%s]", ErrIncompatibleBundle, strings.Join(missing, ", "))
		}
	}
	if len(req.RequiresPlugins) > 0 {
		var missingPlugins []string
		for _, rawSlug := range req.RequiresPlugins {
			slug := strings.TrimSpace(rawSlug)
			if slug == "" {
				continue
			}
			if !hasActiveCapability(activeCapabilities, slug) && !hasActiveCapability(req.ActivePlugins, slug) {
				missingPlugins = append(missingPlugins, slug)
			}
		}
		if len(missingPlugins) > 0 {
			return fmt.Errorf("%w: missing required plugins [%s]", ErrIncompatibleBundle, strings.Join(missingPlugins, ", "))
		}
	}
	return nil
}

func hasActiveCapability(active map[string]bool, wanted string) bool {
	if len(active) == 0 {
		return false
	}
	if active[wanted] {
		return true
	}
	lower := strings.ToLower(wanted)
	if active[lower] {
		return true
	}
	for k, ok := range active {
		if ok && strings.EqualFold(strings.TrimSpace(k), wanted) {
			return true
		}
	}
	return false
}

type parsedSemVer struct {
	major int
	minor int
	patch int
	pre   string
}

func parseSemVerCompat(raw string) (parsedSemVer, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return parsedSemVer{}, fmt.Errorf("invalid semver %q", raw)
	}
	maj, err := strconv.Atoi(parts[0])
	if err != nil || maj < 0 {
		return parsedSemVer{}, fmt.Errorf("invalid semver major %q", raw)
	}
	min, err := strconv.Atoi(parts[1])
	if err != nil || min < 0 {
		return parsedSemVer{}, fmt.Errorf("invalid semver minor %q", raw)
	}
	pat := 0
	if len(parts) == 3 {
		pat, err = strconv.Atoi(parts[2])
		if err != nil || pat < 0 {
			return parsedSemVer{}, fmt.Errorf("invalid semver patch %q", raw)
		}
	}
	return parsedSemVer{major: maj, minor: min, patch: pat, pre: pre}, nil
}

// normalizeDevPre aligns with internal/storage/schema_guard.go: local "-dev" builds
// (e.g. "0.3.0-dev") satisfy the same base release ("0.3.0") while staying strictly older
// than any higher patch/minor/major version (e.g. "0.3.1", "0.4.0", "0.6.0").
func normalizeDevPre(pre string) string {
	p := strings.ToLower(strings.TrimSpace(pre))
	if p == "dev" || strings.HasPrefix(p, "dev.") || strings.HasPrefix(p, "dev-") {
		return ""
	}
	return p
}

func compareSemVerCompat(a, b parsedSemVer) int {
	if a.major != b.major {
		if a.major < b.major {
			return -1
		}
		return 1
	}
	if a.minor != b.minor {
		if a.minor < b.minor {
			return -1
		}
		return 1
	}
	if a.patch != b.patch {
		if a.patch < b.patch {
			return -1
		}
		return 1
	}
	pa := normalizeDevPre(a.pre)
	pb := normalizeDevPre(b.pre)
	switch {
	case pa == pb:
		return 0
	case pa == "":
		return 1
	case pb == "":
		return -1
	case pa < pb:
		return -1
	default:
		return 1
	}
}

// CheckCoreVersionConstraint verifies whether hostVersion satisfies a comma- or space-separated
// semver constraint expression (supporting >=, >, <=, <, =, ==, ^, ~, and *).
func CheckCoreVersionConstraint(hostVersion, constraint string) error {
	c := strings.TrimSpace(constraint)
	if c == "" || c == "*" {
		return nil
	}
	hv, err := parseSemVerCompat(hostVersion)
	if err != nil {
		return fmt.Errorf("host core version %q is not valid semver: %v", hostVersion, err)
	}

	// Split comma- and whitespace-separated range comparators (e.g. ">=0.3.0, <2.0.0" or ">=0.3.0 <1.0.0").
	norm := strings.ReplaceAll(c, ",", " ")
	tokens := strings.Fields(norm)
	if len(tokens) == 0 {
		return nil
	}
	for _, tok := range tokens {
		tok = strings.TrimSpace(tok)
		if tok == "" || tok == "*" {
			continue
		}
		op, verStr := splitVersionComparator(tok)
		tv, err := parseSemVerCompat(verStr)
		if err != nil {
			return fmt.Errorf("invalid requires_core_version constraint %q: %v", tok, err)
		}
		cmp := compareSemVerCompat(hv, tv)
		switch op {
		case ">=":
			if cmp < 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		case ">":
			if cmp <= 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		case "<=":
			if cmp > 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		case "<":
			if cmp >= 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		case "=", "==":
			if cmp != 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		case "^":
			if cmp < 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
			var upper parsedSemVer
			switch {
			case tv.major > 0:
				upper = parsedSemVer{major: tv.major + 1}
			case tv.minor > 0:
				upper = parsedSemVer{major: 0, minor: tv.minor + 1}
			default:
				upper = parsedSemVer{major: 0, minor: 0, patch: tv.patch + 1}
			}
			if compareSemVerCompat(hv, upper) >= 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		case "~":
			if cmp < 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
			upper := parsedSemVer{major: tv.major, minor: tv.minor + 1}
			if compareSemVerCompat(hv, upper) >= 0 {
				return fmt.Errorf("core version %s does not satisfy %s", hostVersion, constraint)
			}
		default:
			return fmt.Errorf("unsupported version comparator %q in %q", op, tok)
		}
	}
	return nil
}

func splitVersionComparator(tok string) (op string, ver string) {
	for _, prefix := range []string{">=", "<=", "==", ">", "<", "^", "~", "="} {
		if strings.HasPrefix(tok, prefix) {
			return prefix, strings.TrimSpace(strings.TrimPrefix(tok, prefix))
		}
	}
	return "=", tok
}
