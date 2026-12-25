package extensions

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxTier1ArtifactDownloadBytes int64 = 16 * 1024 * 1024 // 16 MiB (ADR-0005 Tier 1)
	maxTier2ArtifactDownloadBytes int64 = supervisor.MaxPackageBytes
	defaultArtifactDownloadTime         = 60 * time.Second
)

var (
	// ErrCyclicRegistryDependency is returned when Kahn topological sort detects a cycle in requires_plugins.
	ErrCyclicRegistryDependency = errors.New("registry: cyclic plugin dependency detected")
	// ErrMissingRegistryDependency is returned when a required plugin is missing from catalog and not installed.
	ErrMissingRegistryDependency = errors.New("registry: missing required plugin dependency")
	// ErrRegistryChecksumMismatch is returned when downloaded artifact SHA-256 or byte size mismatches catalog metadata.
	ErrRegistryChecksumMismatch = errors.New("registry: artifact SHA-256 verification failed")
	// ErrRegistryArtifactUnavailable is returned when no matching OS/Arch or Tier 1 package artifact exists.
	ErrRegistryArtifactUnavailable = errors.New("registry: downloadable artifact unavailable for current platform")
)

// BuiltinModuleToggler is an optional runtime hook (implemented by P0-2 built-in module toggle service)
// allowing Preset orchestration to enable/disable built-in L3 modules dynamically without restart.
// When nil, preset apply records skipped_builtin cleanly without failing.
type BuiltinModuleToggler interface {
	EnableBuiltinModule(ctx context.Context, slug string) error
	DisableBuiltinModule(ctx context.Context, slug string) error
	IsBuiltinModuleEnabled(ctx context.Context, slug string) (enabled bool, known bool)
}

// --- Preset Listing API Types ---

type ListPresetsInput struct {
	Mode string `query:"mode" doc:"Optional mode filter: opc | enterprise"`
}

type PresetInstallStatus struct {
	BuiltinModulesEnabled  []string `json:"builtin_modules_enabled"`
	BuiltinModulesDisabled []string `json:"builtin_modules_disabled"`
	PluginsInstalled       []string `json:"plugins_installed"`
	TemplatesInstalled     []string `json:"templates_installed"`
	ThemeApplied           bool     `json:"theme_applied"`
	FullyApplied           bool     `json:"fully_applied"`
}

type PresetCatalogItem struct {
	ID             string                       `json:"id"`
	Version        string                       `json:"version"`
	Mode           string                       `json:"mode"`
	Name           map[string]string            `json:"name"`
	Description    map[string]string            `json:"description"`
	BuiltinModules RegistryPresetBuiltinModules `json:"builtin_modules"`
	Plugins        []string                     `json:"plugins"`
	Templates      []string                     `json:"templates"`
	Theme          string                       `json:"theme,omitempty"`
	Source         string                       `json:"source"`
	Installed      bool                         `json:"installed"`
	Status         PresetInstallStatus          `json:"status"`
}

type ListPresetsOutput struct {
	Body struct {
		Items []PresetCatalogItem `json:"items"`
	}
}

// --- Registry 1-Click Install / Uninstall API Types ---

type RegistryInstallInput struct {
	Body struct {
		Slug      string `json:"slug" required:"true" doc:"Extension slug from the signed registry catalog"`
		AutoStart *bool  `json:"auto_start,omitempty" doc:"Automatically start Tier 2 code plugins after verification (default true)"`
	}
}

type RegistryInstalledStep struct {
	Slug              string `json:"slug"`
	Species           string `json:"species"`
	Tier              string `json:"tier"`
	Version           string `json:"version,omitempty"`
	Action            string `json:"action"` // installed | already_installed
	SHA256            string `json:"sha256,omitempty"`
	SignatureVerified bool   `json:"signature_verified"`
	Running           bool   `json:"running,omitempty"`
}

type RegistryInstallOutput struct {
	Body struct {
		Slug         string                  `json:"slug"`
		InstallOrder []string                `json:"install_order"`
		Steps        []RegistryInstalledStep `json:"steps"`
	}
}

type RegistryUninstallInput struct {
	Body struct {
		Slug string `json:"slug" required:"true" doc:"Installed extension slug to uninstall (never drops database tables)"`
	}
}

type RegistryUninstallOutput struct {
	Body struct {
		Slug            string `json:"slug"`
		Uninstalled     bool   `json:"uninstalled"`
		Kind            string `json:"kind"` // supervisor | fitout | both
		SchemaPreserved bool   `json:"schema_preserved"`
	}
}

// --- Preset Apply API Types ---

type ApplyPresetInput struct {
	Body struct {
		PresetID  string `json:"preset_id" required:"true" doc:"Declarative Preset ID to preview or apply"`
		DryRun    bool   `json:"dry_run,omitempty" doc:"When true, return human-readable change plan without mutating state"`
		AutoStart *bool  `json:"auto_start,omitempty" doc:"Automatically start installed Tier 2 plugins (default true)"`
	}
}

type PresetSkippedItem struct {
	Kind   string `json:"kind"` // builtin_module | plugin | template | theme
	Slug   string `json:"slug"`
	Reason string `json:"reason"`
}

type PresetApplyPlan struct {
	PresetID              string              `json:"preset_id"`
	Mode                  string              `json:"mode"`
	Name                  map[string]string   `json:"name"`
	EnableBuiltinModules  []string            `json:"enable_builtin_modules"`
	DisableBuiltinModules []string            `json:"disable_builtin_modules"`
	InstallPlugins        []string            `json:"install_plugins"`
	InstallTemplates      []string            `json:"install_templates"`
	InstallOrder          []string            `json:"install_order"`
	ApplyTheme            string              `json:"apply_theme,omitempty"`
	AlreadyInstalled      []string            `json:"already_installed"`
	SkippedItems          []PresetSkippedItem `json:"skipped_items"`
	Summary               map[string]string   `json:"summary"`
}

type ApplyPresetOutput struct {
	Body struct {
		PresetID        string                  `json:"preset_id"`
		DryRun          bool                    `json:"dry_run"`
		Applied         bool                    `json:"applied"`
		Plan            PresetApplyPlan         `json:"plan"`
		EnabledBuiltin  []string                `json:"enabled_builtin"`
		DisabledBuiltin []string                `json:"disabled_builtin"`
		SkippedBuiltin  []string                `json:"skipped_builtin"`
		Installed       []RegistryInstalledStep `json:"installed"`
		ThemeApplied    string                  `json:"theme_applied,omitempty"`
		SkippedItems    []PresetSkippedItem     `json:"skipped_items"`
	}
}

// --- Unified Catalog Lookup & Kahn Topological Sort ---

type catalogEntryRecord struct {
	Slug            string
	Species         string // plugin | template | theme
	Tier            string // tier1 | tier2 | tier3 | declarative | sidecar
	Version         string
	Status          string
	RequiresPlugins []string
	Artifacts       *RegistryArtifacts
}

func (r catalogEntryRecord) isTier1() bool {
	t := strings.ToLower(strings.TrimSpace(r.Tier))
	return r.Species == "template" || r.Species == "theme" || t == "tier1" || t == string(extsdk.TierDeclarative)
}

func buildCatalogEntryIndex(snap *discoveredPluginCatalog) map[string]catalogEntryRecord {
	idx := make(map[string]catalogEntryRecord)
	if snap == nil {
		return idx
	}
	for _, ch := range snap.channels {
		if ch.Manifest == nil || strings.TrimSpace(ch.Manifest.Slug) == "" {
			continue
		}
		slug := strings.TrimSpace(ch.Manifest.Slug)
		idx[slug] = catalogEntryRecord{
			Slug:            slug,
			Species:         firstNonEmptyExtString(ch.Meta.Species, "plugin"),
			Tier:            firstNonEmptyExtString(string(ch.Manifest.Runtime.Tier), "tier2"),
			Version:         ch.Manifest.Version,
			Status:          ch.Meta.Status,
			RequiresPlugins: cloneNonEmptyStrings(ch.Meta.RequiresPlugins),
			Artifacts:       ch.Meta.Artifacts,
		}
	}
	for _, sc := range snap.sidecars {
		if sc.Manifest == nil || strings.TrimSpace(sc.Manifest.Slug) == "" {
			continue
		}
		slug := strings.TrimSpace(sc.Manifest.Slug)
		idx[slug] = catalogEntryRecord{
			Slug:            slug,
			Species:         firstNonEmptyExtString(sc.Meta.Species, "plugin"),
			Tier:            firstNonEmptyExtString(string(sc.Manifest.Runtime.Tier), "tier2"),
			Version:         sc.Manifest.Version,
			Status:          sc.Meta.Status,
			RequiresPlugins: cloneNonEmptyStrings(sc.Meta.RequiresPlugins),
			Artifacts:       sc.Meta.Artifacts,
		}
	}
	for _, pk := range snap.packs {
		if pk.Manifest == nil || strings.TrimSpace(pk.Manifest.Slug) == "" {
			continue
		}
		slug := strings.TrimSpace(pk.Manifest.Slug)
		idx[slug] = catalogEntryRecord{
			Slug:            slug,
			Species:         firstNonEmptyExtString(pk.Meta.Species, "template"),
			Tier:            firstNonEmptyExtString(string(pk.Manifest.Runtime.Tier), "tier1"),
			Version:         pk.Manifest.Version,
			Status:          pk.Meta.Status,
			RequiresPlugins: cloneNonEmptyStrings(pk.Meta.RequiresPlugins),
			Artifacts:       pk.Meta.Artifacts,
		}
	}
	for _, th := range snap.themes {
		if th.Manifest == nil || strings.TrimSpace(th.Manifest.Slug) == "" {
			continue
		}
		slug := strings.TrimSpace(th.Manifest.Slug)
		idx[slug] = catalogEntryRecord{
			Slug:            slug,
			Species:         firstNonEmptyExtString(th.Meta.Species, "theme"),
			Tier:            firstNonEmptyExtString(string(th.Manifest.Runtime.Tier), "tier1"),
			Version:         th.Manifest.Version,
			Status:          th.Meta.Status,
			RequiresPlugins: cloneNonEmptyStrings(th.Meta.RequiresPlugins),
			Artifacts:       th.Meta.Artifacts,
		}
	}
	return idx
}

// resolveRegistryInstallOrder computes a deterministic Kahn topological installation order
// (dependencies first, dependents after) across targetSlugs and their transitive requires_plugins.
// Any self-dependency or cycle returns ErrCyclicRegistryDependency.
// Any missing dependency not present in catalog AND not present in alreadyInstalled returns
// ErrMissingRegistryDependency unless allowMissing is true (used for offline preset dry-run planning).
func resolveRegistryInstallOrder(
	targetSlugs []string,
	catalog map[string]catalogEntryRecord,
	alreadyInstalled map[string]bool,
	allowMissing bool,
) (order []string, missing []string, err error) {
	nodes := make(map[string]bool)
	queue := make([]string, 0, len(targetSlugs))
	for _, raw := range targetSlugs {
		s := strings.TrimSpace(raw)
		if s == "" || nodes[s] {
			continue
		}
		nodes[s] = true
		queue = append(queue, s)
	}

	missingSet := make(map[string]bool)
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]

		rec, inCatalog := catalog[curr]
		if !inCatalog {
			if !alreadyInstalled[curr] {
				missingSet[curr] = true
			}
			continue
		}
		for _, depRaw := range rec.RequiresPlugins {
			dep := strings.TrimSpace(depRaw)
			if dep == "" {
				continue
			}
			if dep == curr {
				return nil, nil, fmt.Errorf("%w: %q depends on itself", ErrCyclicRegistryDependency, curr)
			}
			if _, ok := catalog[dep]; !ok && !alreadyInstalled[dep] {
				if !allowMissing {
					return nil, nil, fmt.Errorf("%w: %q requires unknown plugin %q", ErrMissingRegistryDependency, curr, dep)
				}
				missingSet[dep] = true
				continue
			}
			if !nodes[dep] {
				nodes[dep] = true
				queue = append(queue, dep)
			}
		}
	}

	if len(missingSet) > 0 {
		missing = make([]string, 0, len(missingSet))
		for m := range missingSet {
			missing = append(missing, m)
		}
		sort.Strings(missing)
		if !allowMissing {
			return nil, missing, fmt.Errorf("%w: [%s]", ErrMissingRegistryDependency, strings.Join(missing, ", "))
		}
	}

	// Build directed graph: dep -> dependent for all resolved nodes.
	adj := make(map[string]map[string]struct{}, len(nodes))
	inDegree := make(map[string]int, len(nodes))
	for slug := range nodes {
		if missingSet[slug] {
			continue
		}
		adj[slug] = make(map[string]struct{})
		inDegree[slug] = 0
	}

	for slug := range inDegree {
		rec, ok := catalog[slug]
		if !ok {
			continue
		}
		for _, depRaw := range rec.RequiresPlugins {
			dep := strings.TrimSpace(depRaw)
			if dep == "" || missingSet[dep] {
				continue
			}
			if dep == slug {
				return nil, nil, fmt.Errorf("%w: %q depends on itself", ErrCyclicRegistryDependency, slug)
			}
			if _, exists := inDegree[dep]; !exists {
				continue
			}
			if _, edgeExists := adj[dep][slug]; !edgeExists {
				adj[dep][slug] = struct{}{}
				inDegree[slug]++
			}
		}
	}

	ready := make([]string, 0, len(inDegree))
	for slug, deg := range inDegree {
		if deg == 0 {
			ready = append(ready, slug)
		}
	}
	sort.Strings(ready)

	order = make([]string, 0, len(inDegree))
	for len(ready) > 0 {
		curr := ready[0]
		ready = ready[1:]
		order = append(order, curr)

		var nextReady []string
		for dependent := range adj[curr] {
			inDegree[dependent]--
			if inDegree[dependent] == 0 {
				nextReady = append(nextReady, dependent)
			}
		}
		if len(nextReady) > 0 {
			ready = append(ready, nextReady...)
			sort.Strings(ready)
		}
	}

	if len(order) != len(inDegree) {
		var cycleNodes []string
		for slug, deg := range inDegree {
			if deg > 0 {
				cycleNodes = append(cycleNodes, slug)
			}
		}
		sort.Strings(cycleNodes)
		return nil, nil, fmt.Errorf("%w: [%s]", ErrCyclicRegistryDependency, strings.Join(cycleNodes, ", "))
	}
	return order, missing, nil
}

// --- SSRF-Safe Artifact Download & SHA-256 Verification ---

func resolveEntryDownloadArtifact(rec catalogEntryRecord, targetOS, targetArch string) (*RegistryArtifactFile, int64, error) {
	if rec.Artifacts == nil {
		return nil, 0, fmt.Errorf("%w: %q declares no downloadable artifacts", ErrRegistryArtifactUnavailable, rec.Slug)
	}
	if rec.isTier1() {
		if rec.Artifacts.Fdbpkg != nil && strings.TrimSpace(rec.Artifacts.Fdbpkg.URL) != "" {
			capBytes := maxTier1ArtifactDownloadBytes
			if rec.Artifacts.Fdbpkg.MaxSizeBytes > 0 && rec.Artifacts.Fdbpkg.MaxSizeBytes < capBytes {
				capBytes = rec.Artifacts.Fdbpkg.MaxSizeBytes
			}
			return rec.Artifacts.Fdbpkg, capBytes, nil
		}
		if rec.Species == "theme" && rec.Artifacts.ThemeJSON != nil && strings.TrimSpace(rec.Artifacts.ThemeJSON.URL) != "" {
			return rec.Artifacts.ThemeJSON, maxTier1ArtifactDownloadBytes, nil
		}
		return nil, 0, fmt.Errorf("%w: tier1 %q has no fdbpkg artifact", ErrRegistryArtifactUnavailable, rec.Slug)
	}

	// Tier 2 code plugin: look up exact runtime.GOOS-runtime.GOARCH key first.
	archKey := strings.ToLower(strings.TrimSpace(targetOS)) + "-" + strings.ToLower(strings.TrimSpace(targetArch))
	if len(rec.Artifacts.FdbpkgByArch) > 0 {
		if af, ok := rec.Artifacts.FdbpkgByArch[archKey]; ok && strings.TrimSpace(af.URL) != "" {
			return &af, maxTier2ArtifactDownloadBytes, nil
		}
		return nil, 0, fmt.Errorf("%w: %q has no fdbpkg binary for platform %s", ErrRegistryArtifactUnavailable, rec.Slug, archKey)
	}
	if rec.Artifacts.Fdbpkg != nil && strings.TrimSpace(rec.Artifacts.Fdbpkg.URL) != "" {
		return rec.Artifacts.Fdbpkg, maxTier2ArtifactDownloadBytes, nil
	}
	return nil, 0, fmt.Errorf("%w: %q has no downloadable fdbpkg for platform %s (OCI-only or upcoming)", ErrRegistryArtifactUnavailable, rec.Slug, archKey)
}

func newRegistryArtifactHTTPClient(policy netsec.Policy) *http.Client {
	maxRedirects := policy.MaxRedirects
	if maxRedirects <= 0 {
		maxRedirects = netsec.DefaultMaxRedirects
	}
	tr := netsec.NewSafeTransport(policy)
	return &http.Client{
		Timeout:   defaultArtifactDownloadTime,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > maxRedirects {
				return fmt.Errorf("%w: exceeded max %d redirects", netsec.ErrTooManyRedirects, maxRedirects)
			}
			// Fail-closed: validate every redirect hop against SSRF policy and prevent HTTPS -> HTTP downgrade.
			if _, err := policy.ValidateURL(req.URL.String()); err != nil {
				return err
			}
			if len(via) > 0 && strings.EqualFold(via[0].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
				return fmt.Errorf("%w: refusing https -> %s redirect", netsec.ErrSSRFBlocked, req.URL.Scheme)
			}
			if !policy.AllowLoopback && !policy.AllowPrivateLocal && !strings.EqualFold(req.URL.Scheme, "https") {
				return fmt.Errorf("%w: artifact redirect must use https", netsec.ErrSSRFBlocked)
			}
			return nil
		},
	}
}

func downloadVerifiedRegistryArtifact(
	ctx context.Context,
	artifact *RegistryArtifactFile,
	maxBytes int64,
	policy netsec.Policy,
) ([]byte, string, error) {
	if artifact == nil || strings.TrimSpace(artifact.URL) == "" {
		return nil, "", fmt.Errorf("%w: empty artifact URL", ErrRegistryArtifactUnavailable)
	}
	if maxBytes <= 0 || maxBytes > maxTier2ArtifactDownloadBytes {
		maxBytes = maxTier2ArtifactDownloadBytes
	}

	u, err := policy.ValidateURL(artifact.URL)
	if err != nil {
		return nil, "", err
	}
	if !policy.AllowLoopback && !policy.AllowPrivateLocal && !strings.EqualFold(u.Scheme, "https") {
		return nil, "", fmt.Errorf("%w: artifact download requires https URL", netsec.ErrSSRFBlocked)
	}

	client := newRegistryArtifactHTTPClient(policy)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("User-Agent", "fdbase-registry-installer/1.0")

	resp, err := client.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", fmt.Errorf("registry artifact download HTTP %d for %s", resp.StatusCode, u.Redacted())
	}
	if resp.ContentLength > maxBytes {
		return nil, "", fmt.Errorf("%w: content-length %d exceeds cap %d bytes", netsec.ErrBodyTooLarge, resp.ContentLength, maxBytes)
	}

	payload, err := netsec.ReadBodyCapped(resp.Body, maxBytes)
	if err != nil {
		return nil, "", err
	}
	if len(payload) == 0 {
		return nil, "", fmt.Errorf("%w: empty artifact body", ErrRegistryChecksumMismatch)
	}

	sum := sha256.Sum256(payload)
	actualSHA := hex.EncodeToString(sum[:])

	if expectedSHA := strings.ToLower(strings.TrimSpace(artifact.SHA256)); expectedSHA != "" {
		if subtle.ConstantTimeCompare([]byte(actualSHA), []byte(expectedSHA)) != 1 {
			return nil, "", fmt.Errorf("%w: expected %s, got %s", ErrRegistryChecksumMismatch, expectedSHA, actualSHA)
		}
	}
	if artifact.SizeBytes > 0 && int64(len(payload)) != artifact.SizeBytes {
		return nil, "", fmt.Errorf("%w: expected size %d bytes, got %d bytes", ErrRegistryChecksumMismatch, artifact.SizeBytes, len(payload))
	}

	return payload, actualSHA, nil
}

// --- Handler Helpers ---

func (h *Handler) currentNetsecPolicy() netsec.Policy {
	catalogCacheMu.RLock()
	p := catalogNetsecPolicy
	catalogCacheMu.RUnlock()
	return p
}

func (h *Handler) resolvePackageTrustConfig() (trustedKeys []ed25519.PublicKey, requireSig bool, usingServerTrustRoot bool, err error) {
	effectiveRequireSig := h.mustRequireFitoutSignature(false)
	if len(h.FitoutTrustedPublicKeys) > 0 && (!h.AllowUnsignedFitout || effectiveRequireSig) {
		return h.FitoutTrustedPublicKeys, effectiveRequireSig || len(h.FitoutTrustedPublicKeys) > 0, true, nil
	}
	if effectiveRequireSig {
		return nil, true, false, httpx.NewCodedError(http.StatusForbidden, "FITOUT_TRUST_ROOT_UNCONFIGURED", "signature verification requires server-configured FDBASE_FITOUT_TRUSTED_PUBKEYS")
	}
	return nil, false, false, nil
}

func (h *Handler) isBuiltinModuleActive(ctx context.Context, slug string) bool {
	if h == nil {
		return false
	}
	s := strings.TrimSpace(slug)
	if s == "" {
		return false
	}
	if h.BuiltinToggler != nil {
		if enabled, known := h.BuiltinToggler.IsBuiltinModuleEnabled(ctx, s); known {
			return enabled
		}
	}
	if h.Container != nil && h.Container.IsActive(s) {
		return true
	}
	if h.ExtRegistry != nil {
		for _, item := range h.ExtRegistry.List() {
			if strings.EqualFold(item.Slug, s) {
				return true
			}
		}
	}
	return false
}

func (h *Handler) isPluginInstalled(slug string) bool {
	if h == nil {
		return false
	}
	s := strings.TrimSpace(slug)
	if s == "" {
		return false
	}
	if h.PluginSupervisor != nil {
		if _, ok := h.PluginSupervisor.Get(s); ok {
			return true
		}
	}
	if h.WireHub != nil {
		if _, ok := h.WireHub.GetPeer(s); ok {
			return true
		}
	}
	if h.ExtRegistry != nil {
		for _, item := range h.ExtRegistry.List() {
			if strings.EqualFold(item.Slug, s) {
				return true
			}
		}
	}
	return false
}

func (h *Handler) isFitoutInstalled(ctx context.Context, slug string) bool {
	if h == nil || h.OverlayStore == nil {
		return false
	}
	b, err := h.OverlayStore.GetBundle(ctx, strings.TrimSpace(slug))
	return err == nil && b != nil
}

func (h *Handler) collectInstalledSlugs(ctx context.Context) map[string]bool {
	out := make(map[string]bool)
	if h == nil {
		return out
	}
	if h.Container != nil {
		for _, slug := range h.Container.ActivePlugins() {
			out[slug] = true
		}
	}
	if h.ExtRegistry != nil {
		for _, item := range h.ExtRegistry.List() {
			if item.Slug != "" {
				out[item.Slug] = true
			}
		}
	}
	if h.WireHub != nil {
		for _, slug := range h.WireHub.ConnectedSlugs() {
			out[slug] = true
		}
	}
	if h.PluginSupervisor != nil {
		for _, st := range h.PluginSupervisor.List() {
			if st.Slug != "" {
				out[st.Slug] = true
			}
		}
	}
	if h.OverlayStore != nil {
		if bundles, err := h.OverlayStore.ListBundles(ctx); err == nil {
			for _, b := range bundles {
				if b.Slug != "" {
					out[b.Slug] = true
				}
			}
		}
	}
	return out
}

func (h *Handler) emitUIManifestChanged(ctx context.Context, reason string, slugs []string) {
	if h == nil {
		return
	}
	cleaned := cloneNonEmptyStrings(slugs)
	if h.OnUIManifestChanged != nil {
		h.OnUIManifestChanged(ctx, reason, cleaned)
	}
	if h.Container != nil && h.Container.Events() != nil {
		var rnd [8]byte
		_, _ = rand.Read(rnd[:])
		evtID := "uim-" + hex.EncodeToString(rnd[:])
		evt, err := extsdk.NewDomainEvent(
			evtID,
			"ui_manifest_changed",
			"extensions.registry",
			httpx.CurrentOrgID(ctx),
			"",
			"",
			map[string]any{
				"reason": reason,
				"slugs":  nonNilStringSlice(cleaned),
			},
		)
		if err == nil {
			_ = h.Container.Events().Publish(ctx, evt)
		}
	}
}

func (h *Handler) recordRegistryAudit(ctx context.Context, action, targetType, targetID string, detail map[string]any) {
	if h == nil || h.Audit == nil {
		return
	}
	actor := httpx.CurrentActor(ctx)
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		ActorType:  actor.Type,
		ActorID:    actor.ID,
		Action:     action,
		TargetType: targetType,
		TargetID:   strings.TrimSpace(targetID),
		Detail:     detail,
		IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
	})
}

func mapRegistryInstallErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, ErrCyclicRegistryDependency):
		return httpx.NewCodedError(http.StatusBadRequest, "CYCLIC_DEPENDENCY", err.Error())
	case errors.Is(err, ErrMissingRegistryDependency):
		return httpx.NewCodedError(http.StatusUnprocessableEntity, "DEPENDENCY_MISSING", err.Error())
	case errors.Is(err, ErrRegistryChecksumMismatch):
		return httpx.NewCodedError(http.StatusBadRequest, "CHECKSUM_MISMATCH", err.Error())
	case errors.Is(err, ErrRegistryArtifactUnavailable):
		return httpx.NewCodedError(http.StatusUnprocessableEntity, "ARTIFACT_UNAVAILABLE", err.Error())
	case errors.Is(err, netsec.ErrSSRFBlocked),
		errors.Is(err, netsec.ErrCrossOriginRedirect),
		errors.Is(err, netsec.ErrTooManyRedirects),
		errors.Is(err, netsec.ErrInvalidURL):
		return httpx.NewCodedError(http.StatusBadRequest, "SSRF_BLOCKED", err.Error())
	case errors.Is(err, netsec.ErrBodyTooLarge),
		errors.Is(err, supervisor.ErrPackageTooLarge),
		errors.Is(err, fitout.ErrArchiveTooLarge):
		return httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", err.Error())
	case errors.Is(err, supervisor.ErrLocalExecDisabled),
		errors.Is(err, supervisor.ErrDualUIDViolation),
		errors.Is(err, supervisor.ErrPluginNotFound),
		errors.Is(err, supervisor.ErrPluginAlreadyRunning),
		errors.Is(err, supervisor.ErrInvalidPackage),
		errors.Is(err, supervisor.ErrUnsafePath),
		errors.Is(err, supervisor.ErrMultiArchFatPackage),
		errors.Is(err, supervisor.ErrArchMismatch),
		errors.Is(err, supervisor.ErrSignatureRequired),
		errors.Is(err, supervisor.ErrInvalidSignature),
		errors.Is(err, supervisor.ErrUntrustedKey),
		errors.Is(err, supervisor.ErrChecksumMismatch),
		errors.Is(err, supervisor.ErrInvalidManifest):
		return mapSupervisorErr(err)
	case errors.Is(err, fitout.ErrIncompatibleBundle),
		errors.Is(err, fitout.ErrInvalidArchive),
		errors.Is(err, fitout.ErrUnsafePath),
		errors.Is(err, fitout.ErrChecksumMismatch),
		errors.Is(err, fitout.ErrSignatureRequired),
		errors.Is(err, fitout.ErrInvalidSignature),
		errors.Is(err, fitout.ErrUntrustedKey),
		errors.Is(err, fitout.ErrInvalidSpec),
		errors.Is(err, fitout.ErrInvalidInput):
		return mapFitoutErr(err)
	default:
		var se huma.StatusError
		if errors.As(err, &se) {
			return err
		}
		return httpx.MapErr(err)
	}
}

func (h *Handler) installSingleCatalogEntry(
	ctx context.Context,
	rec catalogEntryRecord,
	autoStart bool,
	trustedKeys []ed25519.PublicKey,
	requireSig bool,
	usingServerTrustRoot bool,
	policy netsec.Policy,
	activePlugins map[string]bool,
) (RegistryInstalledStep, error) {
	artifact, maxBytes, err := resolveEntryDownloadArtifact(rec, runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return RegistryInstalledStep{}, err
	}
	payload, actualSHA, err := downloadVerifiedRegistryArtifact(ctx, artifact, maxBytes, policy)
	if err != nil {
		return RegistryInstalledStep{}, err
	}

	if rec.isTier1() {
		store, err := h.requireFitoutLifecycle()
		if err != nil {
			return RegistryInstalledStep{}, err
		}
		extracted, err := fitout.InspectAndExtract(bytes.NewReader(payload), fitout.ExtractOptions{
			TrustedPublicKeys: trustedKeys,
			RequireSignature:  requireSig,
		})
		if err != nil {
			return RegistryInstalledStep{}, err
		}
		spec, defaults, err := fitout.ResolveArchiveSpec(extracted)
		if err != nil {
			return RegistryInstalledStep{}, err
		}
		sigKeyID := ""
		if extracted.Signature != nil {
			sigKeyID = extracted.Signature.KeyID
		}
		serverVerified := usingServerTrustRoot && extracted.SignatureVerified
		actor := httpx.CurrentActor(ctx)
		provisionSchema := spec.StorageIsolation == fitout.StorageIsolationAppSchema
		res, err := store.InstallOrUpgrade(ctx, fitout.InstallInput{
			OrgID:                httpx.CurrentOrgID(ctx),
			Slug:                 spec.Slug,
			Version:              spec.Version,
			DisplayName:          spec.Name.DisplayName(spec.Slug),
			Defaults:             defaults,
			Assets:               spec.Assets,
			Manifest:             spec.ToMap(),
			RequiresCoreVersion:  spec.RequiresCoreVersion,
			RequiredCapabilities: spec.RequiredCapabilities,
			RequiresPlugins:      spec.RequiresPlugins,
			ActivePlugins:        activePlugins,
			Spec:                 spec,
			ArchiveFiles:         extracted.Files,
			BundleSHA256:         extracted.SHA256,
			SignatureVerified:    serverVerified,
			SignatureKeyID:       sigKeyID,
			ProvisionSchema:      provisionSchema,
			Actor:                actor.ID,
		})
		if err != nil {
			return RegistryInstalledStep{}, err
		}
		activePlugins[spec.Slug] = true
		activePlugins[rec.Slug] = true
		return RegistryInstalledStep{
			Slug:              rec.Slug,
			Species:           rec.Species,
			Tier:              "tier1",
			Version:           res.Bundle.Version,
			Action:            "installed",
			SHA256:            actualSHA,
			SignatureVerified: extracted.SignatureVerified,
		}, nil
	}

	// Tier 2 code plugin: dispatch to PluginProcessSupervisor.InstallFromStream (+ Start when autoStart=true).
	sup, err := h.requirePluginSupervisor()
	if err != nil {
		return RegistryInstalledStep{}, err
	}
	if !sup.LocalExecEnabled() {
		return RegistryInstalledStep{}, supervisor.ErrLocalExecDisabled
	}
	st, err := sup.InstallFromStream(ctx, bytes.NewReader(payload), supervisor.InstallOptions{
		TrustedPublicKeys: trustedKeys,
		RequireSignature:  requireSig,
		AutoStart:         autoStart,
	})
	if err != nil {
		return RegistryInstalledStep{}, err
	}
	activePlugins[st.Slug] = true
	activePlugins[rec.Slug] = true
	return RegistryInstalledStep{
		Slug:              st.Slug,
		Species:           rec.Species,
		Tier:              "tier2",
		Version:           st.Version,
		Action:            "installed",
		SHA256:            actualSHA,
		SignatureVerified: st.SignatureVerified,
		Running:           st.State == supervisor.StateRunning,
	}, nil
}

func (h *Handler) computePresetInstallStatus(ctx context.Context, p RegistryPreset) PresetInstallStatus {
	st := PresetInstallStatus{
		BuiltinModulesEnabled:  []string{},
		BuiltinModulesDisabled: []string{},
		PluginsInstalled:       []string{},
		TemplatesInstalled:     []string{},
	}
	allBuiltinsMatch := true
	for _, mod := range p.BuiltinModules.Enable {
		if h.isBuiltinModuleActive(ctx, mod) {
			st.BuiltinModulesEnabled = append(st.BuiltinModulesEnabled, mod)
		} else {
			allBuiltinsMatch = false
		}
	}
	for _, mod := range p.BuiltinModules.Disable {
		if !h.isBuiltinModuleActive(ctx, mod) {
			st.BuiltinModulesDisabled = append(st.BuiltinModulesDisabled, mod)
		} else {
			allBuiltinsMatch = false
		}
	}
	allPluginsMatch := true
	for _, plug := range p.Plugins {
		if h.isPluginInstalled(plug) {
			st.PluginsInstalled = append(st.PluginsInstalled, plug)
		} else {
			allPluginsMatch = false
		}
	}
	allTemplatesMatch := true
	for _, tmpl := range p.Templates {
		if h.isFitoutInstalled(ctx, tmpl) {
			st.TemplatesInstalled = append(st.TemplatesInstalled, tmpl)
		} else {
			allTemplatesMatch = false
		}
	}
	if p.Theme == "" {
		st.ThemeApplied = true
	} else {
		st.ThemeApplied = h.isFitoutInstalled(ctx, p.Theme)
	}
	st.FullyApplied = allBuiltinsMatch && allPluginsMatch && allTemplatesMatch && (p.Theme == "" || st.ThemeApplied)
	return st
}

func (h *Handler) buildPresetApplyPlan(ctx context.Context, preset RegistryPreset, catalog map[string]catalogEntryRecord) (PresetApplyPlan, error) {
	installedSlugs := h.collectInstalledSlugs(ctx)

	targets := make([]string, 0, len(preset.Plugins)+len(preset.Templates))
	targets = append(targets, preset.Plugins...)
	targets = append(targets, preset.Templates...)

	installOrder, missing, err := resolveRegistryInstallOrder(targets, catalog, installedSlugs, true)
	if err != nil {
		return PresetApplyPlan{}, err
	}

	plan := PresetApplyPlan{
		PresetID:              preset.ID,
		Mode:                  preset.Mode,
		Name:                  preset.Name,
		EnableBuiltinModules:  []string{},
		DisableBuiltinModules: []string{},
		InstallPlugins:        []string{},
		InstallTemplates:      []string{},
		InstallOrder:          nonNilStringSlice(installOrder),
		ApplyTheme:            preset.Theme,
		AlreadyInstalled:      []string{},
		SkippedItems:          []PresetSkippedItem{},
	}

	for _, mod := range preset.BuiltinModules.Enable {
		if h.BuiltinToggler == nil {
			plan.SkippedItems = append(plan.SkippedItems, PresetSkippedItem{
				Kind:   "builtin_module",
				Slug:   mod,
				Reason: "builtin module toggler not configured",
			})
			continue
		}
		if !h.isBuiltinModuleActive(ctx, mod) {
			plan.EnableBuiltinModules = append(plan.EnableBuiltinModules, mod)
		}
	}
	for _, mod := range preset.BuiltinModules.Disable {
		if h.BuiltinToggler == nil {
			plan.SkippedItems = append(plan.SkippedItems, PresetSkippedItem{
				Kind:   "builtin_module",
				Slug:   mod,
				Reason: "builtin module toggler not configured",
			})
			continue
		}
		if h.isBuiltinModuleActive(ctx, mod) {
			plan.DisableBuiltinModules = append(plan.DisableBuiltinModules, mod)
		}
	}

	templateSet := make(map[string]bool, len(preset.Templates))
	for _, t := range preset.Templates {
		templateSet[t] = true
	}

	filteredOrder := make([]string, 0, len(installOrder))
	for _, slug := range installOrder {
		if installedSlugs[slug] {
			plan.AlreadyInstalled = append(plan.AlreadyInstalled, slug)
			filteredOrder = append(filteredOrder, slug)
			continue
		}
		rec, ok := catalog[slug]
		if ok {
			if strings.EqualFold(strings.TrimSpace(rec.Status), "upcoming") {
				kind := "plugin"
				if rec.isTier1() || templateSet[slug] {
					kind = "template"
				}
				plan.SkippedItems = append(plan.SkippedItems, PresetSkippedItem{
					Kind:   kind,
					Slug:   slug,
					Reason: "upcoming in signed registry catalog (no released artifact yet)",
				})
				continue
			}
			if _, _, artErr := resolveEntryDownloadArtifact(rec, runtime.GOOS, runtime.GOARCH); artErr != nil {
				kind := "plugin"
				if rec.isTier1() || templateSet[slug] {
					kind = "template"
				}
				plan.SkippedItems = append(plan.SkippedItems, PresetSkippedItem{
					Kind:   kind,
					Slug:   slug,
					Reason: artErr.Error(),
				})
				continue
			}
		}
		filteredOrder = append(filteredOrder, slug)
		if ok && rec.isTier1() {
			plan.InstallTemplates = append(plan.InstallTemplates, slug)
		} else if templateSet[slug] {
			plan.InstallTemplates = append(plan.InstallTemplates, slug)
		} else {
			plan.InstallPlugins = append(plan.InstallPlugins, slug)
		}
	}
	plan.InstallOrder = filteredOrder

	for _, m := range missing {
		kind := "plugin"
		if templateSet[m] {
			kind = "template"
		}
		plan.SkippedItems = append(plan.SkippedItems, PresetSkippedItem{
			Kind:   kind,
			Slug:   m,
			Reason: "not found in signed registry catalog (offline or unavailable)",
		})
	}

	if preset.Theme != "" && h.ThemeApplier == nil {
		if _, ok := catalog[preset.Theme]; !ok && !installedSlugs[preset.Theme] {
			plan.SkippedItems = append(plan.SkippedItems, PresetSkippedItem{
				Kind:   "theme",
				Slug:   preset.Theme,
				Reason: "theme package not found in signed registry catalog",
			})
		}
	}

	plan.Summary = map[string]string{
		"en": fmt.Sprintf(
			"Preset %s (%s): enable %d built-in modules, disable %d built-in modules, install %d plugins and %d templates, theme=%q (%d skipped).",
			preset.ID,
			preset.Mode,
			len(plan.EnableBuiltinModules),
			len(plan.DisableBuiltinModules),
			len(plan.InstallPlugins),
			len(plan.InstallTemplates),
			plan.ApplyTheme,
			len(plan.SkippedItems),
		),
		"zh-CN": fmt.Sprintf(
			"预设组合 %s（%s 模式）：将启用 %d 个内置模块、停用 %d 个内置模块、安装 %d 个插件与 %d 个模板、应用主题 %q（跳过 %d 项）。",
			preset.ID,
			preset.Mode,
			len(plan.EnableBuiltinModules),
			len(plan.DisableBuiltinModules),
			len(plan.InstallPlugins),
			len(plan.InstallTemplates),
			plan.ApplyTheme,
			len(plan.SkippedItems),
		),
	}

	return plan, nil
}

// --- Route Registration ---

func (h *Handler) registerRegistryInstallAndPresetRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-extension-presets",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/presets",
		Summary:     "List declarative ADR-0014 Preset combination manifests (with offline built-in fallback and live install state)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *ListPresetsInput) (*ListPresetsOutput, error) {
		modeFilter := strings.ToLower(strings.TrimSpace(in.Mode))
		if modeFilter != "" && modeFilter != "opc" && modeFilter != "enterprise" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", "mode must be 'opc' or 'enterprise'")
		}

		presets := loadOfficialPresets()
		items := make([]PresetCatalogItem, 0, len(presets))
		for _, p := range presets {
			if modeFilter != "" && !strings.EqualFold(p.Mode, modeFilter) {
				continue
			}
			st := h.computePresetInstallStatus(ctx, p)
			items = append(items, PresetCatalogItem{
				ID:             p.ID,
				Version:        p.Version,
				Mode:           p.Mode,
				Name:           p.Name,
				Description:    p.Description,
				BuiltinModules: p.BuiltinModules,
				Plugins:        nonNilStringSlice(p.Plugins),
				Templates:      nonNilStringSlice(p.Templates),
				Theme:          p.Theme,
				Source:         firstNonEmptyExtString(p.Source, "registry"),
				Installed:      st.FullyApplied,
				Status:         st,
			})
		}

		out := &ListPresetsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "install-registry-extension",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/registry/install",
		Summary:     "1-click install an extension from the signed registry with Kahn dependency ordering, SSRF guard, SHA-256 & Ed25519 verification",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RegistryInstallInput) (*RegistryInstallOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}

		slug := strings.TrimSpace(in.Body.Slug)
		if err := overlay.ValidateFitoutSlug(slug); err != nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		}
		autoStart := true
		if in.Body.AutoStart != nil {
			autoStart = *in.Body.AutoStart
		}

		catSnap := loadDiscoveredPluginCatalogSnapshot()
		catalog := buildCatalogEntryIndex(catSnap)
		if _, ok := catalog[slug]; !ok {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", fmt.Sprintf("extension %q not found in signed registry catalog", slug))
		}

		installedBefore := h.collectInstalledSlugs(ctx)
		installOrder, _, err := resolveRegistryInstallOrder([]string{slug}, catalog, installedBefore, false)
		if err != nil {
			return nil, mapRegistryInstallErr(err)
		}

		trustedKeys, requireSig, usingServerTrustRoot, trustErr := h.resolvePackageTrustConfig()
		if trustErr != nil {
			return nil, trustErr
		}
		policy := h.currentNetsecPolicy()

		steps := make([]RegistryInstalledStep, 0, len(installOrder))
		changedSlugs := make([]string, 0, len(installOrder))
		for _, itemSlug := range installOrder {
			rec, inCatalog := catalog[itemSlug]
			// Dependencies already active/installed on host do not need redundant re-downloads;
			// the explicitly requested slug is always installed/upgraded.
			if itemSlug != slug && installedBefore[itemSlug] {
				species := "plugin"
				tier := "tier2"
				ver := ""
				if inCatalog {
					species = rec.Species
					tier = rec.Tier
					ver = rec.Version
				}
				steps = append(steps, RegistryInstalledStep{
					Slug:    itemSlug,
					Species: species,
					Tier:    tier,
					Version: ver,
					Action:  "already_installed",
				})
				continue
			}
			step, instErr := h.installSingleCatalogEntry(ctx, rec, autoStart, trustedKeys, requireSig, usingServerTrustRoot, policy, installedBefore)
			if instErr != nil {
				return nil, mapRegistryInstallErr(instErr)
			}
			steps = append(steps, step)
			changedSlugs = append(changedSlugs, step.Slug)
		}

		h.emitUIManifestChanged(ctx, "registry_install", changedSlugs)
		h.recordRegistryAudit(ctx, "registry.extension_installed", "registry_extension", slug, map[string]any{
			"slug":          slug,
			"auto_start":    autoStart,
			"install_order": installOrder,
			"steps_count":   len(steps),
		})

		out := &RegistryInstallOutput{}
		out.Body.Slug = slug
		out.Body.InstallOrder = installOrder
		out.Body.Steps = steps
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "uninstall-registry-extension",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/registry/uninstall",
		Summary:     "1-click uninstall a managed Tier 2 plugin or Tier 1 Fit-Out bundle while preserving all database tables and schemas",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RegistryUninstallInput) (*RegistryUninstallOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}

		slug := strings.TrimSpace(in.Body.Slug)
		if err := overlay.ValidateFitoutSlug(slug); err != nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		}

		uninstalledSupervisor := false
		if h.PluginSupervisor != nil {
			if _, ok := h.PluginSupervisor.Get(slug); ok {
				if err := h.PluginSupervisor.Uninstall(ctx, slug); err != nil && !errors.Is(err, supervisor.ErrPluginNotFound) {
					return nil, mapSupervisorErr(err)
				}
				uninstalledSupervisor = true
			}
		}

		uninstalledFitout := false
		if h.FitoutLifecycle != nil {
			orgID := httpx.CurrentOrgID(ctx)
			actor := httpx.CurrentActor(ctx)
			// purgeTenantOverlay=false preserves tenant overlays and all underlying database tables/schemas.
			res, err := h.FitoutLifecycle.Uninstall(ctx, orgID, slug, false, actor.ID)
			if err != nil {
				return nil, mapFitoutErr(err)
			}
			if res != nil && res.Removed {
				uninstalledFitout = true
			}
		}

		if !uninstalledSupervisor && !uninstalledFitout {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", fmt.Sprintf("installed extension %q not found", slug))
		}

		kind := "supervisor"
		switch {
		case uninstalledSupervisor && uninstalledFitout:
			kind = "both"
		case uninstalledFitout:
			kind = "fitout"
		}

		h.emitUIManifestChanged(ctx, "registry_uninstall", []string{slug})
		h.recordRegistryAudit(ctx, "registry.extension_uninstalled", "registry_extension", slug, map[string]any{
			"slug":             slug,
			"kind":             kind,
			"schema_preserved": true,
			"tables_preserved": true,
		})

		out := &RegistryUninstallOutput{}
		out.Body.Slug = slug
		out.Body.Uninstalled = true
		out.Body.Kind = kind
		out.Body.SchemaPreserved = true
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "apply-extension-preset",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/presets/apply",
		Summary:     "Preview (dry_run=true) or apply an ADR-0014 declarative Preset in Kahn topological order",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *ApplyPresetInput) (*ApplyPresetOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if !in.Body.DryRun {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}

		presetID := strings.TrimSpace(in.Body.PresetID)
		if presetID == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", "preset_id is required")
		}

		var targetPreset *RegistryPreset
		for _, p := range loadOfficialPresets() {
			if p.ID == presetID {
				cp := p
				targetPreset = &cp
				break
			}
		}
		if targetPreset == nil {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", fmt.Sprintf("preset %q not found", presetID))
		}

		catSnap := loadDiscoveredPluginCatalogSnapshot()
		catalog := buildCatalogEntryIndex(catSnap)

		plan, err := h.buildPresetApplyPlan(ctx, *targetPreset, catalog)
		if err != nil {
			return nil, mapRegistryInstallErr(err)
		}

		out := &ApplyPresetOutput{}
		out.Body.PresetID = targetPreset.ID
		out.Body.DryRun = in.Body.DryRun
		out.Body.Plan = plan
		out.Body.EnabledBuiltin = []string{}
		out.Body.DisabledBuiltin = []string{}
		out.Body.SkippedBuiltin = []string{}
		out.Body.Installed = []RegistryInstalledStep{}
		out.Body.SkippedItems = append([]PresetSkippedItem(nil), plan.SkippedItems...)

		if in.Body.DryRun {
			out.Body.Applied = false
			return out, nil
		}

		autoStart := true
		if in.Body.AutoStart != nil {
			autoStart = *in.Body.AutoStart
		}

		// 1. Toggle built-in L3 modules via optional BuiltinModuleToggler (never crashes when nil).
		if h.BuiltinToggler == nil {
			for _, mod := range targetPreset.BuiltinModules.Enable {
				out.Body.SkippedBuiltin = append(out.Body.SkippedBuiltin, mod)
			}
			for _, mod := range targetPreset.BuiltinModules.Disable {
				out.Body.SkippedBuiltin = append(out.Body.SkippedBuiltin, mod)
			}
		} else {
			for _, mod := range targetPreset.BuiltinModules.Enable {
				if err := h.BuiltinToggler.EnableBuiltinModule(ctx, mod); err != nil {
					return nil, httpx.MapErr(fmt.Errorf("enable builtin module %q: %w", mod, err))
				}
				out.Body.EnabledBuiltin = append(out.Body.EnabledBuiltin, mod)
			}
			for _, mod := range targetPreset.BuiltinModules.Disable {
				if err := h.BuiltinToggler.DisableBuiltinModule(ctx, mod); err != nil {
					return nil, httpx.MapErr(fmt.Errorf("disable builtin module %q: %w", mod, err))
				}
				out.Body.DisabledBuiltin = append(out.Body.DisabledBuiltin, mod)
			}
		}

		// 2. Install plugins & templates in Kahn topological order.
		var (
			trustedKeys          []ed25519.PublicKey
			requireSig           bool
			usingServerTrustRoot bool
			trustLoaded          bool
		)
		ensureTrustConfig := func() error {
			if trustLoaded {
				return nil
			}
			var trustErr error
			trustedKeys, requireSig, usingServerTrustRoot, trustErr = h.resolvePackageTrustConfig()
			if trustErr != nil {
				return trustErr
			}
			trustLoaded = true
			return nil
		}
		policy := h.currentNetsecPolicy()
		installedSlugs := h.collectInstalledSlugs(ctx)
		changedSlugs := make([]string, 0, len(plan.InstallOrder)+len(out.Body.EnabledBuiltin)+len(out.Body.DisabledBuiltin)+1)
		changedSlugs = append(changedSlugs, out.Body.EnabledBuiltin...)
		changedSlugs = append(changedSlugs, out.Body.DisabledBuiltin...)

		for _, itemSlug := range plan.InstallOrder {
			if installedSlugs[itemSlug] {
				rec := catalog[itemSlug]
				out.Body.Installed = append(out.Body.Installed, RegistryInstalledStep{
					Slug:    itemSlug,
					Species: firstNonEmptyExtString(rec.Species, "plugin"),
					Tier:    firstNonEmptyExtString(rec.Tier, "tier2"),
					Version: rec.Version,
					Action:  "already_installed",
				})
				continue
			}
			rec, ok := catalog[itemSlug]
			if !ok {
				continue
			}
			if err := ensureTrustConfig(); err != nil {
				return nil, err
			}
			step, instErr := h.installSingleCatalogEntry(ctx, rec, autoStart, trustedKeys, requireSig, usingServerTrustRoot, policy, installedSlugs)
			if instErr != nil {
				return nil, mapRegistryInstallErr(instErr)
			}
			out.Body.Installed = append(out.Body.Installed, step)
			changedSlugs = append(changedSlugs, step.Slug)
		}

		// 3. Apply optional theme.
		if themeSlug := strings.TrimSpace(targetPreset.Theme); themeSlug != "" {
			if h.ThemeApplier != nil {
				if err := h.ThemeApplier(ctx, httpx.CurrentOrgID(ctx), themeSlug); err != nil {
					return nil, httpx.MapErr(fmt.Errorf("apply theme %q: %w", themeSlug, err))
				}
				out.Body.ThemeApplied = themeSlug
				changedSlugs = append(changedSlugs, themeSlug)
			} else if rec, ok := catalog[themeSlug]; ok && h.FitoutLifecycle != nil {
				if installedSlugs[themeSlug] {
					out.Body.ThemeApplied = themeSlug
				} else if rec.Artifacts != nil && rec.Artifacts.Fdbpkg != nil && strings.TrimSpace(rec.Artifacts.Fdbpkg.URL) != "" {
					if err := ensureTrustConfig(); err != nil {
						return nil, err
					}
					step, instErr := h.installSingleCatalogEntry(ctx, rec, false, trustedKeys, requireSig, usingServerTrustRoot, policy, installedSlugs)
					if instErr != nil {
						return nil, mapRegistryInstallErr(instErr)
					}
					out.Body.Installed = append(out.Body.Installed, step)
					out.Body.ThemeApplied = themeSlug
					changedSlugs = append(changedSlugs, themeSlug)
				}
			}
		}

		out.Body.Applied = true
		h.emitUIManifestChanged(ctx, "preset_applied", changedSlugs)
		h.recordRegistryAudit(ctx, "preset.applied", "extension_preset", targetPreset.ID, map[string]any{
			"preset_id":        targetPreset.ID,
			"mode":             targetPreset.Mode,
			"enabled_builtin":  out.Body.EnabledBuiltin,
			"disabled_builtin": out.Body.DisabledBuiltin,
			"skipped_builtin":  out.Body.SkippedBuiltin,
			"installed_count":  len(out.Body.Installed),
			"theme_applied":    out.Body.ThemeApplied,
			"skipped_count":    len(out.Body.SkippedItems),
		})

		return out, nil
	})
}
