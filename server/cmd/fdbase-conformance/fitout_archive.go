package main

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
)

// fitoutSuiteOptions configures optional signature verification when certifying .fdbpkg archives.
type fitoutSuiteOptions struct {
	PubKey           string
	RequireSignature bool
}

func isFitoutArchiveTarget(targetPath string) bool {
	clean := strings.TrimSpace(targetPath)
	if clean == "" {
		return false
	}
	if strings.HasSuffix(strings.ToLower(clean), fitout.ArchiveExtension) {
		return true
	}
	info, err := os.Stat(clean)
	if err != nil || info.IsDir() {
		return false
	}
	if strings.HasSuffix(strings.ToLower(clean), ".json") {
		return false
	}
	f, err := os.Open(clean)
	if err != nil {
		return false
	}
	defer f.Close()
	var magic [2]byte
	n, _ := f.Read(magic[:])
	return n == 2 && magic[0] == 0x1f && magic[1] == 0x8b
}

func loadFitoutPublicKey(raw string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("empty --pubkey value")
	}
	content := trimmed
	if info, err := os.Stat(trimmed); err == nil && !info.IsDir() {
		b, readErr := os.ReadFile(trimmed)
		if readErr != nil {
			return nil, fmt.Errorf("read public key file %q: %w", trimmed, readErr)
		}
		content = strings.TrimSpace(string(b))
	}
	return fitout.ParsePublicKeyBase64(content)
}

func runFitoutTargetSuite(targetPath string, opts fitoutSuiteOptions) *Report {
	if isFitoutArchiveTarget(targetPath) {
		return runFitoutArchiveSuite(targetPath, opts)
	}
	return runFitoutBundleSuite(targetPath)
}

func runFitoutArchiveSuite(archivePath string, opts fitoutSuiteOptions) *Report {
	started := time.Now()
	rep := newReport("fitout", "FDBase Fit-Out Bundle Conformance", archivePath)

	var trustedKeys []ed25519.PublicKey
	if pk := strings.TrimSpace(opts.PubKey); pk != "" {
		pub, err := loadFitoutPublicKey(pk)
		if err != nil {
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_signature",
				Category:   "signature",
				Name:       ".fdbpkg Ed25519 Signature Verification",
				Status:     StatusFail,
				Required:   true,
				Detail:     fmt.Sprintf("invalid --pubkey: %v", err),
				DurationMS: time.Since(started).Milliseconds(),
			})
			rep.finalizeFitout(started)
			return rep
		}
		trustedKeys = append(trustedKeys, pub)
	}

	f, err := os.Open(archivePath)
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.archive_safety",
			Category:   "archive",
			Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("open archive %q: %v", archivePath, err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}
	defer f.Close()

	tmpDir, err := os.MkdirTemp("", "fdbase-conformance-fitout-*")
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.archive_safety",
			Category:   "archive",
			Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("create temp dir: %v", err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}
	defer os.RemoveAll(tmpDir)

	extractStart := time.Now()
	extracted, err := fitout.InspectAndExtract(f, fitout.ExtractOptions{
		DestDir:           tmpDir,
		TrustedPublicKeys: trustedKeys,
		RequireSignature:  opts.RequireSignature,
	})
	extractMS := time.Since(extractStart).Milliseconds()

	if err != nil {
		switch {
		case errors.Is(err, fitout.ErrChecksumMismatch):
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_safety",
				Category:   "archive",
				Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
				Status:     StatusPass,
				Required:   true,
				Detail:     "archive structure and entry paths passed safety checks",
				DurationMS: extractMS,
			})
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_checksums",
				Category:   "archive",
				Name:       ".fdbpkg SHA-256 Checksums Integrity",
				Status:     StatusFail,
				Required:   true,
				Detail:     err.Error(),
				DurationMS: extractMS,
			})
		case errors.Is(err, fitout.ErrSignatureRequired),
			errors.Is(err, fitout.ErrInvalidSignature),
			errors.Is(err, fitout.ErrUntrustedKey):
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_safety",
				Category:   "archive",
				Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
				Status:     StatusPass,
				Required:   true,
				Detail:     "archive structure and entry paths passed safety checks",
				DurationMS: extractMS,
			})
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_checksums",
				Category:   "archive",
				Name:       ".fdbpkg SHA-256 Checksums Integrity",
				Status:     StatusPass,
				Required:   true,
				Detail:     "all payload files matched checksums.json",
				DurationMS: extractMS,
			})
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_signature",
				Category:   "signature",
				Name:       ".fdbpkg Ed25519 Signature Verification",
				Status:     StatusFail,
				Required:   true,
				Detail:     err.Error(),
				DurationMS: extractMS,
			})
		default:
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_safety",
				Category:   "archive",
				Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
				Status:     StatusFail,
				Required:   true,
				Detail:     err.Error(),
				DurationMS: extractMS,
			})
		}
		rep.finalizeFitout(started)
		return rep
	}

	rep.Metadata["archive_sha256"] = extracted.SHA256
	rep.Metadata["archive_file_count"] = extracted.FileCount
	rep.Metadata["signature_verified"] = extracted.SignatureVerified
	if extracted.Signature != nil && extracted.Signature.KeyID != "" {
		rep.Metadata["signature_key_id"] = extracted.Signature.KeyID
	}

	rep.addCheck(CheckResult{
		ID:         "fitout.archive_safety",
		Category:   "archive",
		Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
		Status:     StatusPass,
		Required:   true,
		Detail:     fmt.Sprintf("extracted %d regular file(s) (%d bytes, sha256=%s) safely", extracted.FileCount, extracted.TotalBytes, extracted.SHA256),
		DurationMS: extractMS,
	})
	rep.addCheck(CheckResult{
		ID:         "fitout.archive_checksums",
		Category:   "archive",
		Name:       ".fdbpkg SHA-256 Checksums Integrity",
		Status:     StatusPass,
		Required:   true,
		Detail:     fmt.Sprintf("%d file digest(s) verified against checksums.json with zero unlisted entries", len(extracted.Checksums)),
		DurationMS: extractMS,
	})

	sigDetail := "unsigned archive (signature not required)"
	if extracted.SignatureVerified {
		sigDetail = fmt.Sprintf("Ed25519 signature verified (key_id=%s)", extracted.Signature.KeyID)
	} else if extracted.Signature != nil {
		sigDetail = fmt.Sprintf("signature present (key_id=%s, pass --pubkey to verify cryptographically)", extracted.Signature.KeyID)
	}
	rep.addCheck(CheckResult{
		ID:         "fitout.archive_signature",
		Category:   "signature",
		Name:       ".fdbpkg Ed25519 Signature Verification",
		Status:     StatusPass,
		Required:   opts.RequireSignature || len(trustedKeys) > 0,
		Detail:     sigDetail,
		DurationMS: extractMS,
	})

	specStart := time.Now()
	spec, _, specErr := fitout.ResolveArchiveSpec(extracted)
	if specErr != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.spec_validate",
			Category:   "spec",
			Name:       "Declarative fitout.json Spec & Defaults Validation",
			Status:     StatusFail,
			Required:   true,
			Detail:     specErr.Error(),
			DurationMS: time.Since(specStart).Milliseconds(),
		})
	} else {
		rep.Metadata["fitout_slug"] = spec.Slug
		rep.Metadata["fitout_version"] = spec.Version
		rep.addCheck(CheckResult{
			ID:         "fitout.spec_validate",
			Category:   "spec",
			Name:       "Declarative fitout.json Spec & Defaults Validation",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("fitout.json %s@%s (isolation=%s) valid", spec.Slug, spec.Version, spec.StorageIsolation),
			DurationMS: time.Since(specStart).Milliseconds(),
		})
	}

	bundleDir, manifestPath, resolveErr := resolveFitoutTarget(tmpDir)
	if resolveErr != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.resolve",
			Category:   "fitout",
			Name:       "Resolve Fit-Out Bundle Directory & Manifest",
			Status:     StatusFail,
			Required:   true,
			Detail:     resolveErr.Error(),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}

	runFitoutDirChecks(rep, bundleDir, manifestPath)
	rep.finalizeFitout(started)
	return rep
}
