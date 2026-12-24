package fitout

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// ChecksumsFileName is the archive-root file mapping relative paths to lowercase hex SHA-256 digests.
	ChecksumsFileName = "checksums.json"
	// SignatureFileName is the archive-root Ed25519 signature document covering checksums.json.
	SignatureFileName = "signature.ed25519"
	// SpecFileName is the declarative Fit-Out descriptor at the archive root.
	SpecFileName = "fitout.json"
	// SignatureAlgorithmEd25519 identifies Ed25519 signatures.
	SignatureAlgorithmEd25519 = "ed25519"
)

// Sentinel errors returned by the Layer 4 Fit-Out Packaging, Signing, Planning & Lifecycle Engine.
var (
	ErrInvalidArchive    = errors.New("fitout: invalid archive")
	ErrUnsafePath        = errors.New("fitout: unsafe archive path")
	ErrArchiveTooLarge   = errors.New("fitout: archive exceeds size or entry limit")
	ErrChecksumMismatch  = errors.New("fitout: checksum verification failed")
	ErrSignatureRequired = errors.New("fitout: archive signature required")
	ErrInvalidSignature  = errors.New("fitout: invalid ed25519 signature")
	ErrUntrustedKey      = errors.New("fitout: signing key not trusted")
	ErrInvalidSpec       = errors.New("fitout: invalid fit-out spec")
	ErrInvalidInput      = errors.New("fitout: invalid input")
	ErrReleaseNotFound   = errors.New("fitout: release not found")
	ErrNoRollbackTarget  = errors.New("fitout: no rollback target revision available")
)

// KeyPair represents an Ed25519 signing key pair with its derived key identifier.
type KeyPair struct {
	PublicKey     ed25519.PublicKey  `json:"-"`
	PrivateKey    ed25519.PrivateKey `json:"-"`
	KeyID         string             `json:"key_id"`
	PublicKeyB64  string             `json:"public_key_b64"`
	PrivateKeyB64 string             `json:"private_key_b64"`
}

// SignatureDocument is the canonical JSON format stored in signature.ed25519 inside a .fdbpkg archive.
type SignatureDocument struct {
	Algorithm    string `json:"algorithm"`
	KeyID        string `json:"key_id"`
	SignatureB64 string `json:"signature_b64"`
	SignedAt     string `json:"signed_at"`
}

// KeyIDFromPublicKey returns the first 16 lowercase hex characters of SHA-256(pubKey).
func KeyIDFromPublicKey(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:8])
}

// GenerateKeyPair creates a fresh Ed25519 key pair and its canonical 16-hex-char KeyID.
func GenerateKeyPair() (*KeyPair, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("fitout: generate ed25519 keypair: %w", err)
	}
	return &KeyPair{
		PublicKey:     pub,
		PrivateKey:    priv,
		KeyID:         KeyIDFromPublicKey(pub),
		PublicKeyB64:  base64.StdEncoding.EncodeToString(pub),
		PrivateKeyB64: base64.StdEncoding.EncodeToString(priv),
	}, nil
}

// ParsePublicKeyBase64 decodes a base64-encoded Ed25519 public key.
func ParsePublicKeyBase64(b64 string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return nil, fmt.Errorf("%w: decode public key base64: %v", ErrInvalidInput, err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w: ed25519 public key must be %d bytes, got %d", ErrInvalidInput, ed25519.PublicKeySize, len(raw))
	}
	return ed25519.PublicKey(raw), nil
}

// ParsePrivateKeyBase64 decodes a base64-encoded Ed25519 private key (64-byte key or 32-byte seed).
func ParsePrivateKeyBase64(b64 string) (ed25519.PrivateKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return nil, fmt.Errorf("%w: decode private key base64: %v", ErrInvalidInput, err)
	}
	switch len(raw) {
	case ed25519.PrivateKeySize:
		return ed25519.PrivateKey(raw), nil
	case ed25519.SeedSize:
		return ed25519.NewKeyFromSeed(raw), nil
	default:
		return nil, fmt.Errorf("%w: ed25519 private key must be %d or %d bytes, got %d", ErrInvalidInput, ed25519.PrivateKeySize, ed25519.SeedSize, len(raw))
	}
}

// SignChecksums signs checksumsJSON with privKey and returns canonical signature.ed25519 JSON bytes.
// If keyID is empty, it is derived from privKey's public key.
func SignChecksums(checksumsJSON []byte, privKey ed25519.PrivateKey, keyID string) ([]byte, *SignatureDocument, error) {
	return signChecksumsAt(checksumsJSON, privKey, keyID, time.Unix(0, 0).UTC())
}

func signChecksumsAt(checksumsJSON []byte, privKey ed25519.PrivateKey, keyID string, signedAt time.Time) ([]byte, *SignatureDocument, error) {
	if len(checksumsJSON) == 0 {
		return nil, nil, fmt.Errorf("%w: checksums payload is empty", ErrInvalidInput)
	}
	if len(privKey) != ed25519.PrivateKeySize {
		return nil, nil, fmt.Errorf("%w: invalid ed25519 private key length %d", ErrInvalidInput, len(privKey))
	}
	pub, ok := privKey.Public().(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return nil, nil, fmt.Errorf("%w: failed to derive public key", ErrInvalidInput)
	}
	kid := strings.TrimSpace(keyID)
	if kid == "" {
		kid = KeyIDFromPublicKey(pub)
	}
	if signedAt.IsZero() {
		signedAt = time.Unix(0, 0).UTC()
	}
	sig := ed25519.Sign(privKey, checksumsJSON)
	doc := &SignatureDocument{
		Algorithm:    SignatureAlgorithmEd25519,
		KeyID:        kid,
		SignatureB64: base64.StdEncoding.EncodeToString(sig),
		SignedAt:     signedAt.UTC().Format(time.RFC3339),
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return nil, nil, fmt.Errorf("fitout: marshal signature document: %w", err)
	}
	raw = append(raw, '\n')
	return raw, doc, nil
}

// VerifyChecksumsSignature verifies sigJSON over checksumsJSON against one or more trusted Ed25519 public keys.
func VerifyChecksumsSignature(checksumsJSON, sigJSON []byte, trustedKeys []ed25519.PublicKey) (*SignatureDocument, error) {
	if len(sigJSON) == 0 {
		return nil, ErrSignatureRequired
	}
	var doc SignatureDocument
	if err := json.Unmarshal(sigJSON, &doc); err != nil {
		return nil, fmt.Errorf("%w: parse signature.ed25519: %v", ErrInvalidSignature, err)
	}
	if strings.ToLower(strings.TrimSpace(doc.Algorithm)) != SignatureAlgorithmEd25519 {
		return nil, fmt.Errorf("%w: unsupported algorithm %q", ErrInvalidSignature, doc.Algorithm)
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(doc.SignatureB64))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, fmt.Errorf("%w: malformed ed25519 signature bytes", ErrInvalidSignature)
	}
	if len(trustedKeys) == 0 {
		return nil, fmt.Errorf("%w: no trusted public keys configured", ErrUntrustedKey)
	}

	var keyIDMatched bool
	for _, pub := range trustedKeys {
		if len(pub) != ed25519.PublicKeySize {
			continue
		}
		derivedID := KeyIDFromPublicKey(pub)
		if doc.KeyID != "" && doc.KeyID != derivedID {
			continue
		}
		keyIDMatched = true
		if ed25519.Verify(pub, checksumsJSON, sigBytes) {
			return &doc, nil
		}
	}
	if keyIDMatched {
		return nil, fmt.Errorf("%w: signature verification failed for key_id %q", ErrInvalidSignature, doc.KeyID)
	}
	return nil, fmt.Errorf("%w: key_id %q not in trusted key set", ErrUntrustedKey, doc.KeyID)
}
