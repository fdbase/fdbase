package httpx

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func writeTrustedESMBundleFixture(t *testing.T, baseDir, pluginID string, official, enterprise bool) string {
	t.Helper()
	entryBody := []byte("export function mount() { return true; }\n")
	sum := sha256.Sum256(entryBody)
	digest := hex.EncodeToString(sum[:])

	pluginDir := filepath.Join(baseDir, pluginID)
	bundleDir := filepath.Join(pluginDir, digest)
	if err := os.MkdirAll(bundleDir, 0o755); err != nil {
		t.Fatalf("mkdir bundle dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "entry.js"), entryBody, 0o644); err != nil {
		t.Fatalf("write entry.js: %v", err)
	}
	meta := UIManifestTrustedESMPlugin{
		PluginID:         pluginID,
		Version:          "1.0.0",
		Entry:            "entry.js",
		SHA256:           digest,
		OfficialSigned:   official,
		EnterpriseSigned: enterprise,
		RenderMode:       "trusted_esm",
		Slots:            []string{"nav.workspace"},
	}
	rawMeta, err := json.Marshal(meta)
	if err != nil {
		t.Fatalf("marshal metadata: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "metadata.json"), rawMeta, 0o644); err != nil {
		t.Fatalf("write metadata.json: %v", err)
	}
	return digest
}

func TestLoadVerifiedTrustedESMDescriptorsTier15EnterpriseSigned(t *testing.T) {
	baseDir := t.TempDir()
	officialDigest := writeTrustedESMBundleFixture(t, baseDir, "ext-official", true, false)
	entDigest := writeTrustedESMBundleFixture(t, baseDir, "ext-enterprise", false, true)
	_ = writeTrustedESMBundleFixture(t, baseDir, "ext-unsigned", false, false)

	got := LoadVerifiedTrustedESMDescriptors(baseDir)
	if len(got) != 2 {
		t.Fatalf("expected 2 verified plugins (official + enterprise), got %d: %+v", len(got), got)
	}
	byID := map[string]UIManifestTrustedESMPlugin{}
	for _, p := range got {
		byID[p.PluginID] = p
	}

	ent, ok := byID["ext-enterprise"]
	if !ok {
		t.Fatalf("expected ext-enterprise to be accepted")
	}
	if ent.OfficialSigned || !ent.EnterpriseSigned {
		t.Fatalf("unexpected signature flags on ext-enterprise: %+v", ent)
	}
	if ent.EntryURL != "/api/v1/ext/trusted-esm/ext-enterprise/"+entDigest+"/entry.js" {
		t.Fatalf("unexpected entry_url for ext-enterprise: %q", ent.EntryURL)
	}

	off, ok := byID["ext-official"]
	if !ok || !off.OfficialSigned || off.EnterpriseSigned || off.SHA256 != officialDigest {
		t.Fatalf("unexpected ext-official descriptor: %+v", off)
	}

	if _, bad := byID["ext-unsigned"]; bad {
		t.Fatalf("unsigned plugin must be rejected fail-closed")
	}

	etagBefore := computeUIManifestETag(1, "workspace", false, false, false, false, nil, nil, nil, ent)
	entFlipped := ent
	entFlipped.EnterpriseSigned = false
	etagAfter := computeUIManifestETag(1, "workspace", false, false, false, false, nil, nil, nil, entFlipped)
	if etagBefore == etagAfter {
		t.Fatalf("expected ETag to change when EnterpriseSigned changes")
	}
}
