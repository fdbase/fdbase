package fitout_test

import (
	"bytes"
	"crypto/ed25519"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
)

func TestStarterPacks_ZeroLegacySQPKG_And_CanonicalL4FdbpkgValidation(t *testing.T) {
	packsRoot, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "plugins", "packs"))
	if err != nil {
		t.Fatalf("resolve plugins/packs dir: %v", err)
	}
	if _, err := os.Stat(packsRoot); err != nil {
		t.Skipf("plugins/packs not available: %v", err)
	}

	// 1. Enforce ZERO legacy sqpkg.json files remain under plugins/packs/.
	var legacy []string
	if err := filepath.WalkDir(packsRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !d.IsDir() && strings.EqualFold(d.Name(), "sqpkg.json") {
			legacy = append(legacy, p)
		}
		return nil
	}); err != nil {
		t.Fatalf("walk plugins/packs: %v", err)
	}
	if len(legacy) > 0 {
		t.Fatalf("legacy sqpkg.json files found under plugins/packs/: %v", legacy)
	}

	// 2. Pack each starter pack directory into a signed deterministic .fdbpkg, extract & verify via canonical L4 spec.
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	entries, err := os.ReadDir(packsRoot)
	if err != nil {
		t.Fatalf("readdir %s: %v", packsRoot, err)
	}
	validated := 0
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		validated++
		packDir := filepath.Join(packsRoot, e.Name())
		t.Run(e.Name(), func(t *testing.T) {
			var pkgBuf bytes.Buffer
			packRes, err := fitout.PackDir(packDir, &pkgBuf, fitout.PackOptions{
				PrivateKey: kp.PrivateKey,
				KeyID:      kp.KeyID,
			})
			if err != nil {
				t.Fatalf("PackDir(%s): %v", e.Name(), err)
			}
			if !packRes.Signed || packRes.FileCount < 5 {
				t.Fatalf("unexpected PackResult for %s: %+v", e.Name(), packRes)
			}

			extracted, err := fitout.InspectAndExtract(bytes.NewReader(pkgBuf.Bytes()), fitout.ExtractOptions{
				TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
				RequireSignature:  true,
			})
			if err != nil {
				t.Fatalf("InspectAndExtract(%s): %v", e.Name(), err)
			}
			if !extracted.SignatureVerified {
				t.Fatalf("expected verified signature for %s", e.Name())
			}

			spec, defaults, err := fitout.ResolveArchiveSpec(extracted)
			if err != nil {
				t.Fatalf("ResolveArchiveSpec(%s): %v", e.Name(), err)
			}
			if spec.SchemaVersion != fitout.SpecSchemaVersion {
				t.Fatalf("unexpected schema_version %q", spec.SchemaVersion)
			}
			if len(defaults) == 0 {
				t.Fatalf("expected resolved Layer 2 defaults for %s", e.Name())
			}
		})
	}
	if validated < 3 {
		t.Fatalf("expected >=3 starter packs validated, got %d", validated)
	}
}
