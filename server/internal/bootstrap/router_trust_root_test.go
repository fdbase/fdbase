package bootstrap

import (
	"bytes"
	"crypto/ed25519"
	"testing"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/manifest"
)

func TestResolveDefaultTrustedPublicKeys_OutOfTheBoxOfficialRoot(t *testing.T) {
	official := manifest.OfficialRootPublicKeys()
	if len(official) == 0 {
		t.Fatal("manifest.OfficialRootPublicKeys() returned empty")
	}

	// 1. Default production (no env set, allowUnsigned=false): MUST trust built-in OfficialRootPublicKeys!
	keys := resolveDefaultTrustedPublicKeys("", false)
	if len(keys) != len(official) || !bytes.Equal(keys[0], official[0]) {
		t.Fatalf("expected built-in official root key by default, got %d keys", len(keys))
	}

	// 2. Operator adds custom key via FDBASE_FITOUT_TRUSTED_PUBKEYS -> merges & deduplicates with official root.
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	merged := resolveDefaultTrustedPublicKeys(kp.PublicKeyB64+","+kp.PublicKeyB64, false)
	if len(merged) != len(official)+1 {
		t.Fatalf("expected official + 1 unique operator key, got %d", len(merged))
	}
	if !bytes.Equal(merged[0], official[0]) || !bytes.Equal(merged[1], kp.PublicKey) {
		t.Fatalf("unexpected merged trust root order/keys")
	}

	// 3. Explicit FDBASE_ALLOW_UNSIGNED_FITOUT=true keeps empty trust root when env is unset so dev unsigned bundles work.
	devKeys := resolveDefaultTrustedPublicKeys("", true)
	if len(devKeys) != 0 {
		t.Fatalf("expected 0 trust root keys when allowUnsigned=true and env empty, got %d", len(devKeys))
	}

	// 4. buildExtensionsHandler wires official root key automatically across all 4 deploy modes without env config.
	t.Setenv("FDBASE_FITOUT_TRUSTED_PUBKEYS", "")
	t.Setenv("FDBASE_ALLOW_UNSIGNED_FITOUT", "")
	for _, mode := range []string{config.DeployModeDocker, config.DeployModeHelm, config.DeployModeSystemd, config.DeployModeOEM, config.DeployModeBinary} {
		h := buildExtensionsHandler(ControlPlaneRuntime{Cfg: config.Config{DeployMode: mode}}, nil, nil)
		if h == nil {
			t.Fatalf("buildExtensionsHandler(%s) returned nil", mode)
		}
		if len(h.FitoutTrustedPublicKeys) == 0 || !bytes.Equal(h.FitoutTrustedPublicKeys[0], ed25519.PublicKey(official[0])) {
			t.Fatalf("deployMode=%s missing built-in official root public key: got %d keys", mode, len(h.FitoutTrustedPublicKeys))
		}
	}
}
