package extensions

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestRegistryInstall_Tier15TrustedESMDispatch(t *testing.T) {
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	b64 := buildSignedTrustedESMFDBPkgB64(t, rootPub, rootPriv, sampleTrustedESMTablesProManifest, map[string][]byte{
		"index.mjs": []byte("export function mount(host) { return host.sdkVersion; }\n"),
	}, false)
	archiveBytes, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatalf("decode archive b64: %v", err)
	}
	sum := sha256.Sum256(archiveBytes)
	archiveSHA := hex.EncodeToString(sum[:])

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/gzip")
		_, _ = w.Write(archiveBytes)
	}))
	defer ts.Close()

	esmStore := NewTrustedESMStore(t.TempDir())
	h := &Handler{
		TrustedESM:         esmStore,
		TrustedESMRootKeys: []ed25519.PublicKey{rootPub},
	}

	rec := catalogEntryRecord{
		Slug:           "plugin-tables-pro",
		Species:        "plugin",
		Tier:           "tier1.5",
		UsesTrustedESM: true,
		Version:        "1.0.0",
		Status:         "published",
		Artifacts: &RegistryArtifacts{
			Fdbpkg: &RegistryArtifactFile{
				URL:    ts.URL + "/plugin-tables-pro.fdbpkg",
				SHA256: archiveSHA,
			},
		},
	}
	active := map[string]bool{}
	step, err := h.installSingleCatalogEntry(
		context.Background(),
		rec,
		true,
		[]ed25519.PublicKey{rootPub},
		true,
		true,
		netsec.Policy{AllowLoopback: true},
		active,
		nil,
	)
	if err != nil {
		t.Fatalf("installSingleCatalogEntry(tier1.5): %v", err)
	}
	if step.Tier != "tier1.5" || step.Slug != "plugin-tables-pro" || !step.SignatureVerified {
		t.Fatalf("unexpected tier1.5 install step: %+v", step)
	}
	if !h.isPluginInstalled("plugin-tables-pro") {
		t.Fatalf("expected isPluginInstalled('plugin-tables-pro')=true after tier1.5 install")
	}
}

func TestCASScopeAllowed_HonorsManifestV2DeclaredScopes(t *testing.T) {
	reg := registry.New()
	m := &extsdk.ManifestV2{
		SchemaVersion:  extsdk.SchemaVersionV2,
		ID:             "ext.mail-archive",
		Slug:           "ext-mail-archive",
		Version:        "0.15.0",
		Name:           map[string]string{"en": "Mail Archive"},
		License:        "Apache-2.0",
		DeclaredScopes: []string{ScopeBlobCASRead, ScopeBlobCASWrite},
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
			Endpoint:  "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
		},
	}
	if err := reg.UpsertManifest(m, nil); err != nil {
		t.Fatalf("UpsertManifest: %v", err)
	}
	h := &Handler{ExtRegistry: reg}

	pluginScopes := []string{"ext:manage:ext-mail-archive"}
	if !h.pluginCASScopeAllowed(pluginScopes, "ext-mail-archive", ScopeBlobCASRead) {
		t.Fatalf("expected DeclaredScopes blob:cas_read to be allowed")
	}
	if !h.pluginCASScopeAllowed(pluginScopes, "ext-mail-archive", ScopeBlobCASWrite) {
		t.Fatalf("expected DeclaredScopes blob:cas_write to be allowed")
	}
	if h.pluginCASScopeAllowed(pluginScopes, "ext-mail-archive", ScopeBlobCASGC) {
		t.Fatalf("expected undeclared blob:cas_gc to be denied (fail-closed)")
	}
}
