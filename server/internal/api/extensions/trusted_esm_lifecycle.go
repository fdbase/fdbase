package extensions

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxTrustedESMArchiveBytes = 32 << 20 // 32 MiB uncompressed cap
	maxTrustedESMArchiveFiles = 128
	trustedESMManifestFile    = "fdbase-extension.json"
	trustedESMSignatureFile   = "signature.ed25519"
)

// InstallTrustedESMInput accepts either a signed .fdbpkg archive (archive_b64) OR a direct
// signed manifest + assets bundle for official Tier 1.5 Trusted ESM installation.
type InstallTrustedESMInput struct {
	Body struct {
		ArchiveB64       string            `json:"archive_b64,omitempty" doc:"Base64-encoded .fdbpkg tar.gz archive containing fdbase-extension.json, checksums.json, signature.ed25519, and flat ESM assets"`
		ManifestJSON     string            `json:"manifest_json,omitempty" doc:"Raw fdbase-extension.json ManifestV2 payload (when installing without archive_b64)"`
		Manifest         json.RawMessage   `json:"manifest,omitempty" doc:"Optional inline JSON ManifestV2 object (alternative to manifest_json)"`
		Signature        string            `json:"signature,omitempty" doc:"Ed25519 signature (OfficialSignatureDocument JSON, base64, or hex) produced by an official root key"`
		SignedPayloadB64 string            `json:"signed_payload_b64,omitempty" doc:"Optional base64-encoded signed payload (e.g. checksums.json) covered by signature"`
		AssetsB64        map[string]string `json:"assets_b64,omitempty" doc:"Map of single-segment asset filename (.js/.mjs/.css/.map) to base64-encoded content"`
		Assets           map[string]string `json:"assets,omitempty" doc:"Map of single-segment asset filename (.js/.mjs/.css/.map) to UTF-8 text content"`
	}
}

// InstallTrustedESMOutput returns the verified, content-addressed Trusted ESM plugin descriptor.
type InstallTrustedESMOutput struct {
	Body struct {
		Plugin     TrustedESMPluginRecord `json:"plugin"`
		AssetCount int                    `json:"asset_count"`
	}
}

// UninstallTrustedESMInput identifies a Trusted ESM plugin to remove.
type UninstallTrustedESMInput struct {
	PluginID string `path:"plugin_id" doc:"Trusted ESM plugin identifier / slug"`
}

// UninstallTrustedESMOutput confirms removal of an installed Trusted ESM plugin.
type UninstallTrustedESMOutput struct {
	Body struct {
		Deleted  bool   `json:"deleted"`
		PluginID string `json:"plugin_id"`
	}
}

func (h *Handler) effectiveTrustedESMRootKeys() []ed25519.PublicKey {
	if len(h.TrustedESMRootKeys) > 0 {
		return h.TrustedESMRootKeys
	}
	if len(h.FitoutTrustedPublicKeys) > 0 {
		return h.FitoutTrustedPublicKeys
	}
	return extmanifest.OfficialRootPublicKeys()
}

func (h *Handler) listTrustedESMDescriptors() []httpx.UIManifestTrustedESMPlugin {
	store := h.effectiveTrustedESMStore()
	if store == nil {
		return []httpx.UIManifestTrustedESMPlugin{}
	}
	records, err := store.ListInstalled()
	if err != nil || len(records) == 0 {
		return []httpx.UIManifestTrustedESMPlugin{}
	}
	out := make([]httpx.UIManifestTrustedESMPlugin, 0, len(records))
	for _, rec := range records {
		slots := make([]string, len(rec.Slots))
		copy(slots, rec.Slots)
		out = append(out, httpx.UIManifestTrustedESMPlugin{
			PluginID:       rec.PluginID,
			Version:        rec.Version,
			SHA256:         rec.SHA256,
			Entry:          rec.Entry,
			EntryURL:       rec.EntryURL,
			Slots:          slots,
			SDKVersion:     rec.SDKVersion,
			MobileFallback: rec.MobileFallback,
			OfficialSigned: rec.OfficialSigned || rec.EnterpriseSigned,
			RenderMode:     rec.RenderMode,
		})
	}
	return out
}

func (h *Handler) recordTrustedESMAudit(ctx context.Context, action, pluginID string, detail map[string]any) {
	if h == nil || h.Audit == nil {
		return
	}
	actor := httpx.CurrentActor(ctx)
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		ActorType:  actor.Type,
		ActorID:    actor.ID,
		Action:     action,
		TargetType: "trusted_esm_plugin",
		TargetID:   strings.TrimSpace(pluginID),
		Detail:     detail,
		IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
	})
}

func mapTrustedESMInstallErr(err error) error {
	var incompat *extsdk.HostSDKIncompatibleError
	if errors.As(err, &incompat) {
		return httpx.NewCodedError(http.StatusUnprocessableEntity, "TRUSTED_ESM_SDK_INCOMPATIBLE", err.Error())
	}
	switch {
	case errors.Is(err, extmanifest.ErrTrustedESMRequiresOfficialSignature):
		return httpx.NewCodedError(http.StatusForbidden, "TRUSTED_ESM_SIGNATURE_REQUIRED", err.Error())
	case errors.Is(err, extmanifest.ErrTrustedESMUntrustedSigner):
		return httpx.NewCodedError(http.StatusForbidden, "TRUSTED_ESM_UNTRUSTED_SIGNER", err.Error())
	case errors.Is(err, extmanifest.ErrTrustedESMInvalidSignature):
		return httpx.NewCodedError(http.StatusForbidden, "TRUSTED_ESM_INVALID_SIGNATURE", err.Error())
	case errors.Is(err, extmanifest.ErrTrustedESMMissingHostSDKRange):
		return httpx.NewCodedError(http.StatusBadRequest, "TRUSTED_ESM_MISSING_SDK_RANGE", err.Error())
	case errors.Is(err, ErrTrustedESMTooLarge):
		return httpx.NewCodedError(http.StatusRequestEntityTooLarge, "TRUSTED_ESM_TOO_LARGE", err.Error())
	case errors.Is(err, ErrTrustedESMInvalidParam):
		return httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_ASSET", err.Error())
	case errors.Is(err, ErrTrustedESMIntegrityError):
		return httpx.NewCodedError(http.StatusConflict, "TRUSTED_ESM_INTEGRITY_FAILED", err.Error())
	default:
		return httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_BUNDLE", err.Error())
	}
}

func (h *Handler) registerTrustedESMLifecycleRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID:  "install-trusted-esm-plugin",
		Method:       http.MethodPost,
		Path:         "/api/v1/extensions/trusted-esm/install",
		Summary:      "Verify official Ed25519 signature and atomically install a Tier 1.5 Trusted ESM plugin bundle",
		Tags:         []string{"Extensions"},
		MaxBodyBytes: 32 << 20,
	}, func(ctx context.Context, in *InstallTrustedESMInput) (*InstallTrustedESMOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		bundle, err := parseTrustedESMInstallPayload(in)
		if err != nil {
			return nil, mapTrustedESMInstallErr(err)
		}
		rec, assetCount, err := h.installParsedTrustedESM(ctx, bundle, h.effectiveTrustedESMRootKeys())
		if err != nil {
			return nil, err
		}
		out := &InstallTrustedESMOutput{}
		out.Body.Plugin = rec
		out.Body.AssetCount = assetCount
		return out, nil
	})
	h.registerTrustedESMUninstallRoute(api)
}

func (h *Handler) installTrustedESMArchiveBytes(ctx context.Context, rawArchive []byte, rootKeys []ed25519.PublicKey) (TrustedESMPluginRecord, int, error) {
	bundle, err := extractTrustedESMArchive(rawArchive, "")
	if err != nil {
		return TrustedESMPluginRecord{}, 0, mapTrustedESMInstallErr(err)
	}
	if len(rootKeys) == 0 {
		rootKeys = h.effectiveTrustedESMRootKeys()
	}
	return h.installParsedTrustedESM(ctx, bundle, rootKeys)
}

func (h *Handler) installParsedTrustedESM(ctx context.Context, bundle *parsedTrustedESMInstall, rootKeys []ed25519.PublicKey) (TrustedESMPluginRecord, int, error) {
	store := h.effectiveTrustedESMStore()
	if store == nil || store.BaseDir() == "" {
		return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusServiceUnavailable, "TRUSTED_ESM_STORE_UNAVAILABLE", "trusted esm store is not configured")
	}

	opts := extmanifest.TrustedESMAdmissionOptions{
		HostSDKVersion:     extmanifest.DefaultHostSDKVersion,
		OfficialRootKeys:   rootKeys,
		EnterpriseRootKeys: h.TrustedESMEnterpriseKeys,
		SignedPayload:      bundle.signedPayload,
		Signature:          bundle.signature,
	}
	m, err := extmanifest.ValidateManifestV2Bytes(bundle.manifestRaw, opts)
	if err != nil {
		return TrustedESMPluginRecord{}, 0, mapTrustedESMInstallErr(err)
	}
	if !m.UsesTrustedESM() {
		return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_MANIFEST", "manifest must declare renderMode=\"trusted_esm\"")
	}
	if !ValidateTrustedESMPluginID(m.Slug) {
		return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_PLUGIN_ID", fmt.Sprintf("invalid plugin_id %q", m.Slug))
	}

	signerKeyID, trustTier, err := extmanifest.VerifyTrustedESMSignatureWithOptions(opts)
	if err != nil {
		return TrustedESMPluginRecord{}, 0, mapTrustedESMInstallErr(err)
	}

	if len(bundle.assets) == 0 {
		return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_BUNDLE", "bundle must include at least one ESM asset")
	}
	for name, content := range bundle.assets {
		if !ValidateTrustedESMAssetName(name) {
			return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_ASSET", fmt.Sprintf("unsafe or disallowed asset filename %q", name))
		}
		if int64(len(content)) > MaxTrustedESMAssetBytes {
			return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusRequestEntityTooLarge, "TRUSTED_ESM_TOO_LARGE", fmt.Sprintf("asset %q exceeds max size", name))
		}
	}

	entry := extractTrustedESMEntry(m)
	if !ValidateTrustedESMAssetName(entry) {
		return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_ENTRY", fmt.Sprintf("manifest entry %q must be a single-segment allowlisted ESM asset", entry))
	}
	if _, ok := bundle.assets[entry]; !ok {
		return TrustedESMPluginRecord{}, 0, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_ENTRY", fmt.Sprintf("declared entry asset %q not found in bundle assets", entry))
	}

	bundleSHA, err := store.StoreBundle(m.Slug, bundle.assets)
	if err != nil {
		return TrustedESMPluginRecord{}, 0, mapTrustedESMInstallErr(err)
	}

	rec := TrustedESMPluginRecord{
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
	if err := store.RegisterInstalled(rec); err != nil {
		return TrustedESMPluginRecord{}, 0, mapTrustedESMInstallErr(err)
	}

	h.emitUIManifestChanged(ctx, "trusted_esm_install", []string{rec.PluginID})
	h.recordTrustedESMAudit(ctx, "trusted_esm.install", rec.PluginID, map[string]any{
		"version":       rec.Version,
		"sha256":        rec.SHA256,
		"entry":         rec.Entry,
		"slots":         rec.Slots,
		"signer_key_id": rec.SignerKeyID,
		"trust_tier":    trustTier,
		"asset_count":   len(bundle.assets),
	})
	return rec, len(bundle.assets), nil
}

func (h *Handler) registerTrustedESMUninstallRoute(api huma.API) {

	huma.Register(api, huma.Operation{
		OperationID: "uninstall-trusted-esm-plugin",
		Method:      http.MethodDelete,
		Path:        "/api/v1/extensions/trusted-esm/{plugin_id}",
		Summary:     "Uninstall a Tier 1.5 Trusted ESM plugin and purge its content-addressed bundles",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *UninstallTrustedESMInput) (*UninstallTrustedESMOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		pluginID := strings.TrimSpace(in.PluginID)
		if !ValidateTrustedESMPluginID(pluginID) {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_TRUSTED_ESM_PLUGIN_ID", fmt.Sprintf("invalid plugin_id %q", in.PluginID))
		}
		store := h.effectiveTrustedESMStore()
		if store == nil || store.BaseDir() == "" {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "TRUSTED_ESM_STORE_UNAVAILABLE", "trusted esm store is not configured")
		}
		deleted, err := store.DeletePlugin(pluginID)
		if err != nil {
			return nil, mapTrustedESMInstallErr(err)
		}
		if !deleted {
			return nil, httpx.NewCodedError(http.StatusNotFound, "TRUSTED_ESM_NOT_FOUND", fmt.Sprintf("trusted esm plugin %q is not installed", pluginID))
		}
		h.emitUIManifestChanged(ctx, "trusted_esm_uninstall", []string{pluginID})
		h.recordTrustedESMAudit(ctx, "trusted_esm.uninstall", pluginID, map[string]any{
			"deleted": true,
		})
		out := &UninstallTrustedESMOutput{}
		out.Body.Deleted = true
		out.Body.PluginID = pluginID
		return out, nil
	})
}

type parsedTrustedESMInstall struct {
	manifestRaw   []byte
	signature     []byte
	signedPayload []byte
	assets        map[string][]byte
}

func parseTrustedESMInstallPayload(in *InstallTrustedESMInput) (*parsedTrustedESMInstall, error) {
	if in == nil {
		return nil, fmt.Errorf("request body is required")
	}
	if archB64 := strings.TrimSpace(in.Body.ArchiveB64); archB64 != "" {
		rawArch, err := base64.StdEncoding.DecodeString(archB64)
		if err != nil || len(rawArch) == 0 {
			return nil, fmt.Errorf("archive_b64 must be a valid non-empty base64 .fdbpkg archive")
		}
		return extractTrustedESMArchive(rawArch, strings.TrimSpace(in.Body.Signature))
	}

	var manifestRaw []byte
	if s := strings.TrimSpace(in.Body.ManifestJSON); s != "" {
		manifestRaw = []byte(in.Body.ManifestJSON)
	} else if len(bytes.TrimSpace(in.Body.Manifest)) > 0 {
		manifestRaw = in.Body.Manifest
	} else {
		return nil, fmt.Errorf("manifest_json, manifest, or archive_b64 is required")
	}

	assets := make(map[string][]byte, len(in.Body.AssetsB64)+len(in.Body.Assets))
	for name, b64Val := range in.Body.AssetsB64 {
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64Val))
		if err != nil {
			return nil, fmt.Errorf("assets_b64[%q]: invalid base64: %w", name, err)
		}
		assets[name] = decoded
	}
	for name, textVal := range in.Body.Assets {
		if _, dup := assets[name]; dup {
			return nil, fmt.Errorf("duplicate asset %q in both assets and assets_b64", name)
		}
		assets[name] = []byte(textVal)
	}

	signedPayload := manifestRaw
	if spB64 := strings.TrimSpace(in.Body.SignedPayloadB64); spB64 != "" {
		dec, err := base64.StdEncoding.DecodeString(spB64)
		if err != nil || len(dec) == 0 {
			return nil, fmt.Errorf("signed_payload_b64 must be valid non-empty base64")
		}
		if err := verifySignedChecksumsIfJSON(dec, manifestRaw, assets); err != nil {
			return nil, err
		}
		signedPayload = dec
	}

	return &parsedTrustedESMInstall{
		manifestRaw:   manifestRaw,
		signature:     []byte(strings.TrimSpace(in.Body.Signature)),
		signedPayload: signedPayload,
		assets:        assets,
	}, nil
}

// verifySignedChecksumsIfJSON checks that if signedPayload is a JSON checksums document
// (flat filename->sha256 map OR {"algorithm":"sha256","files":{...}} envelope), every
// uploaded asset and the manifest match their signed SHA-256 digests.
func verifySignedChecksumsIfJSON(payload, manifestRaw []byte, assets map[string][]byte) error {
	trimmed := bytes.TrimSpace(payload)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	checksums, err := parseTrustedESMChecksums(trimmed)
	if err != nil {
		return nil
	}
	// Verify manifest digest when present in checksums map.
	if wantManifestHex, ok := checksums[trustedESMManifestFile]; ok {
		gotHex := sha256Hex(manifestRaw)
		if !strings.EqualFold(strings.TrimSpace(wantManifestHex), gotHex) {
			return fmt.Errorf("%w: manifest sha256 mismatch against signed checksums", ErrTrustedESMIntegrityError)
		}
	}
	for name, content := range assets {
		wantHex, ok := checksums[name]
		if !ok {
			return fmt.Errorf("%w: asset %q missing from signed checksums", ErrTrustedESMIntegrityError, name)
		}
		if !strings.EqualFold(strings.TrimSpace(wantHex), sha256Hex(content)) {
			return fmt.Errorf("%w: asset %q sha256 mismatch against signed checksums", ErrTrustedESMIntegrityError, name)
		}
	}
	return nil
}

// parseTrustedESMChecksums accepts either a flat {"file": "<sha256>"} map OR the
// structured envelope {"algorithm": "sha256", "files": {"file": "<sha256>"}}.
func parseTrustedESMChecksums(raw []byte) (map[string]string, error) {
	var envelope struct {
		Algorithm string            `json:"algorithm"`
		Files     map[string]string `json:"files"`
	}
	if err := json.Unmarshal(raw, &envelope); err == nil && len(envelope.Files) > 0 {
		if alg := strings.ToLower(strings.TrimSpace(envelope.Algorithm)); alg != "" && alg != "sha256" {
			return nil, fmt.Errorf("unsupported checksums algorithm %q", envelope.Algorithm)
		}
		return envelope.Files, nil
	}
	var flat map[string]string
	if err := json.Unmarshal(raw, &flat); err != nil || len(flat) == 0 {
		return nil, fmt.Errorf("malformed %s", TrustedESMChecksumsFile)
	}
	return flat, nil
}

func extractTrustedESMArchive(raw []byte, sigOverride string) (*parsedTrustedESMInstall, error) {
	gzr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("open trusted-esm archive gzip: %w", err)
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	files := make(map[string][]byte)
	var totalBytes int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read trusted-esm archive tar: %w", err)
		}
		if hdr.Typeflag == tar.TypeDir || hdr.Typeflag == tar.TypeXHeader || hdr.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			return nil, fmt.Errorf("%w: unsupported non-regular archive entry %q", ErrTrustedESMInvalidParam, hdr.Name)
		}
		cleanName := strings.TrimPrefix(path.Clean(strings.ReplaceAll(hdr.Name, "\\", "/")), "./")
		if cleanName == "" || cleanName == "." || strings.HasPrefix(cleanName, "/") || strings.Contains(cleanName, "..") {
			return nil, fmt.Errorf("%w: unsafe archive entry path %q", ErrTrustedESMInvalidParam, hdr.Name)
		}
		if len(files) >= maxTrustedESMArchiveFiles {
			return nil, fmt.Errorf("%w: archive exceeds max file count %d", ErrTrustedESMTooLarge, maxTrustedESMArchiveFiles)
		}
		if hdr.Size > MaxTrustedESMAssetBytes {
			return nil, fmt.Errorf("%w: archive entry %q exceeds max size", ErrTrustedESMTooLarge, cleanName)
		}
		data, err := io.ReadAll(io.LimitReader(tr, MaxTrustedESMAssetBytes+1))
		if err != nil {
			return nil, fmt.Errorf("read archive entry %q: %w", cleanName, err)
		}
		if int64(len(data)) > MaxTrustedESMAssetBytes {
			return nil, fmt.Errorf("%w: archive entry %q exceeds max size", ErrTrustedESMTooLarge, cleanName)
		}
		totalBytes += int64(len(data))
		if totalBytes > maxTrustedESMArchiveBytes {
			return nil, fmt.Errorf("%w: archive exceeds max uncompressed size", ErrTrustedESMTooLarge)
		}
		if _, dup := files[cleanName]; dup {
			return nil, fmt.Errorf("%w: duplicate archive entry %q", ErrTrustedESMInvalidParam, cleanName)
		}
		files[cleanName] = data
	}

	manifestRaw, ok := files[trustedESMManifestFile]
	if !ok {
		return nil, fmt.Errorf("archive missing required %s", trustedESMManifestFile)
	}
	checksumsRaw, ok := files[TrustedESMChecksumsFile]
	if !ok {
		return nil, fmt.Errorf("archive missing required %s", TrustedESMChecksumsFile)
	}
	checksums, err := parseTrustedESMChecksums(checksumsRaw)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrTrustedESMIntegrityError, err)
	}

	var sigBytes []byte
	if sigOverride != "" {
		sigBytes = []byte(sigOverride)
	} else if rawSig, ok := files[trustedESMSignatureFile]; ok {
		sigBytes = bytes.TrimSpace(rawSig)
	}

	assets := make(map[string][]byte)
	for rel, content := range files {
		if rel == TrustedESMChecksumsFile || rel == trustedESMSignatureFile || rel == "SHA256SUMS" {
			continue
		}
		wantHex, listed := checksums[rel]
		if !listed {
			return nil, fmt.Errorf("%w: archive file %q missing from %s", ErrTrustedESMIntegrityError, rel, TrustedESMChecksumsFile)
		}
		if !strings.EqualFold(strings.TrimSpace(wantHex), sha256Hex(content)) {
			return nil, fmt.Errorf("%w: archive file %q sha256 mismatch", ErrTrustedESMIntegrityError, rel)
		}
		if rel == trustedESMManifestFile {
			continue
		}
		// Any non-manifest asset bundled for serving must be a flat single-segment allowlisted ESM asset.
		if trustedESMContentType(rel) != "" || !strings.Contains(rel, "/") {
			if ValidateTrustedESMAssetName(rel) {
				assets[rel] = content
			} else if strings.HasSuffix(strings.ToLower(rel), ".js") || strings.HasSuffix(strings.ToLower(rel), ".mjs") || strings.HasSuffix(strings.ToLower(rel), ".css") || strings.HasSuffix(strings.ToLower(rel), ".map") {
				return nil, fmt.Errorf("%w: unsafe ESM asset name %q", ErrTrustedESMInvalidParam, rel)
			}
		}
	}
	for rel := range checksums {
		if _, exists := files[rel]; !exists {
			return nil, fmt.Errorf("%w: %s references missing file %q", ErrTrustedESMIntegrityError, TrustedESMChecksumsFile, rel)
		}
	}

	return &parsedTrustedESMInstall{
		manifestRaw:   manifestRaw,
		signature:     sigBytes,
		signedPayload: checksumsRaw,
		assets:        assets,
	}, nil
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func extractTrustedESMEntry(m *extsdk.ManifestV2) string {
	if m == nil {
		return ""
	}
	if m.UI != nil && strings.TrimSpace(m.UI.Entry) != "" {
		return strings.TrimSpace(m.UI.Entry)
	}
	for i := range m.UISlots {
		if m.UISlots[i].RenderMode == extsdk.RenderModeTrustedESM && strings.TrimSpace(m.UISlots[i].Entry) != "" {
			return strings.TrimSpace(m.UISlots[i].Entry)
		}
	}
	return ""
}

func extractTrustedESMSlots(m *extsdk.ManifestV2) []string {
	if m == nil {
		return []string{}
	}
	seen := make(map[string]struct{})
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s != "" {
			seen[s] = struct{}{}
		}
	}
	for i := range m.UISlots {
		sl := &m.UISlots[i]
		if sl.Props != nil {
			switch raw := sl.Props["table_extension_slots"].(type) {
			case []any:
				for _, item := range raw {
					if s, ok := item.(string); ok {
						add(s)
					}
				}
			case []string:
				for _, s := range raw {
					add(s)
				}
			}
		}
		if len(seen) == 0 && sl.RenderMode == extsdk.RenderModeTrustedESM {
			add(sl.Slot)
		}
	}
	out := make([]string, 0, len(seen))
	for s := range seen {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func extractTrustedESMMobileFallback(m *extsdk.ManifestV2) string {
	if m == nil {
		return ""
	}
	if m.UI != nil && strings.TrimSpace(m.UI.MobileFallback) != "" {
		return strings.TrimSpace(m.UI.MobileFallback)
	}
	for i := range m.UISlots {
		if m.UISlots[i].Props == nil {
			continue
		}
		switch raw := m.UISlots[i].Props["mobile_fallback"].(type) {
		case string:
			if s := strings.TrimSpace(raw); s != "" {
				return s
			}
		case map[string]any:
			if mode, ok := raw["mode"].(string); ok && strings.TrimSpace(mode) != "" {
				return strings.TrimSpace(mode)
			}
		}
	}
	return ""
}
