package extensions

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	// ErrRegistryHostVersionIncompatible is returned when an entry's minHostVersion exceeds the running host version.
	ErrRegistryHostVersionIncompatible = errors.New("registry: extension requires a newer FDBase host version")
	// ErrRegistryEntryYankedOrRevoked is returned when an entry or artifact SHA-256 is yanked or revoked.
	ErrRegistryEntryYankedOrRevoked = errors.New("registry: extension release has been yanked or revoked")
)

func (r catalogEntryRecord) isTier15() bool {
	if r.UsesTrustedESM {
		return true
	}
	t := strings.ToLower(strings.TrimSpace(r.Tier))
	if t == "tier1.5" || t == "trusted_esm" || t == string(extsdk.RenderModeTrustedESM) {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(r.RenderMode), string(extsdk.RenderModeTrustedESM)) {
		return true
	}
	return r.Manifest != nil && r.Manifest.UsesTrustedESM()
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
			MinHostVersion:  ch.Meta.MinHostVersion,
			Yanked:          ch.Meta.Yanked,
			YankReason:      ch.Meta.YankReason,
			RenderMode:      firstNonEmptyExtString(ch.Meta.RenderMode, string(ch.Manifest.EffectiveUIRenderMode())),
			RequiresPlugins: cloneNonEmptyStrings(ch.Meta.RequiresPlugins),
			Artifacts:       ch.Meta.Artifacts,
			Manifest:        ch.Manifest,
		}
	}
	for _, sc := range snap.sidecars {
		if sc.Manifest == nil || strings.TrimSpace(sc.Manifest.Slug) == "" {
			continue
		}
		slug := strings.TrimSpace(sc.Manifest.Slug)
		tierStr := firstNonEmptyExtString(string(sc.Manifest.Runtime.Tier), "tier2")
		if sc.Manifest.UsesTrustedESM() || strings.EqualFold(sc.Meta.RenderMode, string(extsdk.RenderModeTrustedESM)) {
			tierStr = "tier1.5"
		}
		idx[slug] = catalogEntryRecord{
			Slug:            slug,
			Species:         firstNonEmptyExtString(sc.Meta.Species, "plugin"),
			Tier:            tierStr,
			UsesTrustedESM:  sc.Manifest.UsesTrustedESM(),
			Version:         sc.Manifest.Version,
			Status:          sc.Meta.Status,
			MinHostVersion:  sc.Meta.MinHostVersion,
			Yanked:          sc.Meta.Yanked,
			YankReason:      sc.Meta.YankReason,
			RenderMode:      firstNonEmptyExtString(sc.Meta.RenderMode, string(sc.Manifest.EffectiveUIRenderMode())),
			RequiresPlugins: cloneNonEmptyStrings(sc.Meta.RequiresPlugins),
			Artifacts:       sc.Meta.Artifacts,
			Manifest:        sc.Manifest,
		}
	}
	for _, pk := range snap.packs {
		if pk.Manifest == nil || strings.TrimSpace(pk.Manifest.Slug) == "" {
			continue
		}
		slug := strings.TrimSpace(pk.Manifest.Slug)
		tierStr := firstNonEmptyExtString(string(pk.Manifest.Runtime.Tier), "tier1")
		if pk.Manifest.UsesTrustedESM() || strings.EqualFold(pk.Meta.RenderMode, string(extsdk.RenderModeTrustedESM)) {
			tierStr = "tier1.5"
		}
		idx[slug] = catalogEntryRecord{
			Slug:            slug,
			Species:         firstNonEmptyExtString(pk.Meta.Species, "template"),
			Tier:            tierStr,
			UsesTrustedESM:  pk.Manifest.UsesTrustedESM(),
			Version:         pk.Manifest.Version,
			Status:          pk.Meta.Status,
			MinHostVersion:  pk.Meta.MinHostVersion,
			Yanked:          pk.Meta.Yanked,
			YankReason:      pk.Meta.YankReason,
			RenderMode:      firstNonEmptyExtString(pk.Meta.RenderMode, string(pk.Manifest.EffectiveUIRenderMode())),
			RequiresPlugins: cloneNonEmptyStrings(pk.Meta.RequiresPlugins),
			Artifacts:       pk.Meta.Artifacts,
			Manifest:        pk.Manifest,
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
			MinHostVersion:  th.Meta.MinHostVersion,
			Yanked:          th.Meta.Yanked,
			YankReason:      th.Meta.YankReason,
			RenderMode:      th.Meta.RenderMode,
			RequiresPlugins: cloneNonEmptyStrings(th.Meta.RequiresPlugins),
			Artifacts:       th.Meta.Artifacts,
			Manifest:        th.Manifest,
		}
	}
	return idx
}

// EffectiveHostVersion returns the running host SemVer string (supporting Handler.HostVersion or
// FDBASE_HOST_VERSION_OVERRIDE in tests, defaulting to config.Version).
func (h *Handler) EffectiveHostVersion() string {
	if h != nil {
		if v := strings.TrimSpace(h.HostVersion); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(os.Getenv("FDBASE_HOST_VERSION_OVERRIDE")); v != "" {
		return v
	}
	return strings.TrimSpace(config.Version)
}

func isHostVersionCompatible(hostVer, minHostVer string) bool {
	minTrim := strings.TrimSpace(minHostVer)
	if minTrim == "" {
		return true
	}
	hostBase := strings.TrimSpace(hostVer)
	// Strip "-dev" pre-release tag on local development builds so e.g. "0.10.0-dev" satisfies minHostVersion "0.10.0".
	if idx := strings.Index(hostBase, "-dev"); idx > 0 {
		hostBase = hostBase[:idx]
	}
	cmp, ok := supervisor.ComparePluginSemver(hostBase, minTrim)
	if !ok {
		// Fail-closed on unparseable minHostVersion requirements.
		return false
	}
	return cmp >= 0
}

func (h *Handler) validateCatalogEntryInstallable(rec catalogEntryRecord, snap *discoveredPluginCatalog) error {
	if rec.Yanked || strings.EqualFold(strings.TrimSpace(rec.Status), "yanked") {
		reason := strings.TrimSpace(rec.YankReason)
		if reason == "" {
			reason = "marked yanked in signed registry index"
		}
		return fmt.Errorf("%w: %q (%s)", ErrRegistryEntryYankedOrRevoked, rec.Slug, reason)
	}
	if minHost := strings.TrimSpace(rec.MinHostVersion); minHost != "" {
		hostVer := h.EffectiveHostVersion()
		if !isHostVersionCompatible(hostVer, minHost) {
			return fmt.Errorf("%w: %q requires minHostVersion %s, current host is %s", ErrRegistryHostVersionIncompatible, rec.Slug, minHost, hostVer)
		}
	}
	if snap != nil && len(snap.revokedPackageSHA256s) > 0 && rec.Artifacts != nil {
		revSHA := make(map[string]bool, len(snap.revokedPackageSHA256s))
		for _, sha := range snap.revokedPackageSHA256s {
			revSHA[strings.ToLower(strings.TrimSpace(sha))] = true
		}
		checkAF := func(af *RegistryArtifactFile) error {
			if af == nil {
				return nil
			}
			s := strings.ToLower(strings.TrimSpace(af.SHA256))
			if s != "" && revSHA[s] {
				return fmt.Errorf("%w: artifact sha256 %s for %q is revoked", ErrRegistryEntryYankedOrRevoked, s, rec.Slug)
			}
			return nil
		}
		if err := checkAF(rec.Artifacts.Fdbpkg); err != nil {
			return err
		}
		for _, af := range rec.Artifacts.FdbpkgByArch {
			afCopy := af
			if err := checkAF(&afCopy); err != nil {
				return err
			}
		}
	}
	return nil
}

func (h *Handler) isTrustedESMInstalled(slug string) bool {
	if h == nil {
		return false
	}
	store := h.effectiveTrustedESMStore()
	if store == nil || store.BaseDir() == "" {
		return false
	}
	recs, err := store.ListInstalled()
	if err != nil {
		return false
	}
	for _, r := range recs {
		if strings.EqualFold(r.PluginID, strings.TrimSpace(slug)) {
			return true
		}
	}
	return false
}

func (h *Handler) installTier15CatalogEntry(
	ctx context.Context,
	rec catalogEntryRecord,
	payload []byte,
	actualSHA string,
	revokedKeyIDs []string,
	activePlugins map[string]bool,
) (RegistryInstalledStep, error) {
	store := h.effectiveTrustedESMStore()
	if store == nil || store.BaseDir() == "" {
		return RegistryInstalledStep{}, httpx.NewCodedError(http.StatusServiceUnavailable, "TRUSTED_ESM_STORE_UNAVAILABLE", "trusted esm store is not configured")
	}
	bundle, err := extractTrustedESMArchive(payload, "")
	if err != nil {
		return RegistryInstalledStep{}, mapTrustedESMInstallErr(err)
	}
	opts := extmanifest.TrustedESMAdmissionOptions{
		HostSDKVersion:     extmanifest.DefaultHostSDKVersion,
		OfficialRootKeys:   h.effectiveTrustedESMRootKeys(),
		EnterpriseRootKeys: h.TrustedESMEnterpriseKeys,
		RevokedKeyIDs:      revokedKeyIDs,
		SignedPayload:      bundle.signedPayload,
		Signature:          bundle.signature,
	}
	m, err := extmanifest.ValidateManifestV2Bytes(bundle.manifestRaw, opts)
	if err != nil {
		return RegistryInstalledStep{}, mapTrustedESMInstallErr(err)
	}
	if !m.UsesTrustedESM() {
		return RegistryInstalledStep{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_MANIFEST", "tier1.5 package manifest must declare renderMode=\"trusted_esm\"")
	}
	if !ValidateTrustedESMPluginID(m.Slug) {
		return RegistryInstalledStep{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_PLUGIN_ID", fmt.Sprintf("invalid plugin_id %q", m.Slug))
	}
	signerKeyID, trustTier, err := extmanifest.VerifyTrustedESMSignatureWithOptions(opts)
	if err != nil {
		return RegistryInstalledStep{}, mapTrustedESMInstallErr(err)
	}
	if len(bundle.assets) == 0 {
		return RegistryInstalledStep{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_BUNDLE", "tier1.5 bundle must include at least one ESM asset")
	}
	entry := extractTrustedESMEntry(m)
	if !ValidateTrustedESMAssetName(entry) {
		return RegistryInstalledStep{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_ENTRY", fmt.Sprintf("invalid entry asset %q", entry))
	}
	if _, ok := bundle.assets[entry]; !ok {
		return RegistryInstalledStep{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_ENTRY", fmt.Sprintf("declared entry asset %q not found in bundle", entry))
	}
	bundleSHA, err := store.StoreBundle(m.Slug, bundle.assets)
	if err != nil {
		return RegistryInstalledStep{}, mapTrustedESMInstallErr(err)
	}
	pluginRec := TrustedESMPluginRecord{
		PluginID:         m.Slug,
		Version:          m.Version,
		SHA256:           bundleSHA,
		Entry:            entry,
		EntryURL:         TrustedESMEntryURL(m.Slug, bundleSHA, entry),
		Slots:            extractTrustedESMSlots(m),
		SDKVersion:       m.EffectiveHostSDKRange(),
		MobileFallback:   extractTrustedESMMobileFallback(m),
		OfficialSigned:   trustTier == extmanifest.SignerTrustOfficial,
		EnterpriseSigned: trustTier == extmanifest.SignerTrustEnterpriseFDE,
		RenderMode:       string(extsdk.RenderModeTrustedESM),
		SignerKeyID:      signerKeyID,
		InstalledAt:      time.Now().UTC().Format(time.RFC3339),
	}
	if err := store.RegisterInstalled(pluginRec); err != nil {
		return RegistryInstalledStep{}, mapTrustedESMInstallErr(err)
	}
	h.recordTrustedESMAudit(ctx, "trusted_esm.registry_install", pluginRec.PluginID, map[string]any{
		"version":       pluginRec.Version,
		"sha256":        pluginRec.SHA256,
		"archive_sha":   actualSHA,
		"entry":         pluginRec.Entry,
		"signer_key_id": pluginRec.SignerKeyID,
		"trust_tier":    trustTier,
	})
	activePlugins[m.Slug] = true
	activePlugins[rec.Slug] = true
	return RegistryInstalledStep{
		Slug:              m.Slug,
		Species:           firstNonEmptyExtString(rec.Species, "plugin"),
		Tier:              "tier1.5",
		Version:           m.Version,
		Action:            "installed",
		SHA256:            actualSHA,
		SignatureVerified: true,
	}, nil
}
