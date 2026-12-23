package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	// MasterKeySize is the required length of AES-256 / HKDF root key material (32 bytes).
	MasterKeySize = 32

	// MasterKeyFilename is the auto-generated key file stored inside DataDir with 0600 permissions.
	MasterKeyFilename = ".master.key"

	// CiphertextPrefix identifies v1 AES-256-GCM random-nonce envelopes.
	CiphertextPrefix = "enc:v1:"

	// Standard HKDF derivation domains defined by FDBase architecture.
	DomainSecrets  = "secrets:v1"
	DomainAppHMAC  = "app-hmac:v1"
	DomainRunToken = "run-token:v1"
)

var (
	ErrEmptyAAD          = errors.New("crypto: row-level AAD is required and must not be empty")
	ErrEmptyDomain       = errors.New("crypto: HKDF domain must not be empty")
	ErrInvalidMasterKey  = errors.New("crypto: master key must decode to 32 bytes")
	ErrInvalidCiphertext = errors.New("crypto: malformed ciphertext envelope")
	ErrUnknownKeyID      = errors.New("crypto: unknown key id")
	ErrDecryptFailed     = errors.New("crypto: authentication failed (bad key, ciphertext, or AAD)")
	ErrMissingKeySource  = errors.New("crypto: either MasterKey or DataDir must be provided")

	hkdfSalt = []byte("fdbase:hkdf:v1")
)

type keyEntry struct {
	id  string
	raw []byte
}

// VaultConfig configures the master key manager and zero-downtime key rotation.
type VaultConfig struct {
	// MasterKey is optional raw/hex/base64-encoded 32-byte primary key.
	// If empty, Vault reads FDBASE_MASTER_KEY,
	// or loads/auto-generates <DataDir>/.master.key with 0600 permissions.
	MasterKey string

	// MasterKeyPrev is an optional previous 32-byte key for zero-downtime rotation.
	// If empty, Vault reads FDBASE_MASTER_KEY_PREV.
	MasterKeyPrev string

	// DataDir holds .master.key when MasterKey is not supplied via config or env.
	DataDir string

	// DisableEnv disables automatic fallback to FDBASE_MASTER_KEY* environment variables.
	DisableEnv bool
}

// Vault manages FDBase's root key, HKDF domain-separated subkeys, and AEAD encryption.
type Vault struct {
	primary keyEntry
	prev    *keyEntry
	byID    map[string]keyEntry
}

// NewVault initializes a Vault from config, environment variables, or <DataDir>/.master.key.
func NewVault(cfg VaultConfig) (*Vault, error) {
	primaryStr := strings.TrimSpace(cfg.MasterKey)
	prevStr := strings.TrimSpace(cfg.MasterKeyPrev)

	if !cfg.DisableEnv {
		if primaryStr == "" {
			primaryStr = strings.TrimSpace(os.Getenv("FDBASE_MASTER_KEY"))
		}
		if prevStr == "" {
			prevStr = strings.TrimSpace(os.Getenv("FDBASE_MASTER_KEY_PREV"))
		}
	}

	var primaryRaw []byte
	var err error
	if primaryStr != "" {
		primaryRaw, err = ParseMasterKey([]byte(primaryStr))
		if err != nil {
			return nil, fmt.Errorf("primary key: %w", err)
		}
	} else {
		if strings.TrimSpace(cfg.DataDir) == "" {
			return nil, ErrMissingKeySource
		}
		primaryRaw, err = loadOrCreateKeyFile(filepath.Join(cfg.DataDir, MasterKeyFilename))
		if err != nil {
			return nil, err
		}
	}

	primary := makeKeyEntry(primaryRaw)
	v := &Vault{
		primary: primary,
		byID: map[string]keyEntry{
			primary.id: primary,
		},
	}

	if prevStr != "" {
		prevRaw, err := ParseMasterKey([]byte(prevStr))
		if err != nil {
			return nil, fmt.Errorf("previous key: %w", err)
		}
		prev := makeKeyEntry(prevRaw)
		if prev.id != primary.id {
			v.prev = &prev
			v.byID[prev.id] = prev
		}
	}

	return v, nil
}

// PrimaryKeyID returns the deterministic short key identifier for the active master key.
func (v *Vault) PrimaryKeyID() string {
	return v.primary.id
}

// HasPreviousKey reports whether a previous master key is loaded for zero-downtime rotation.
func (v *Vault) HasPreviousKey() bool {
	return v.prev != nil
}

// RowAAD builds a canonical row-level AAD binding table name, primary row ID, and column name.
func RowAAD(table, rowID, column string) []byte {
	return []byte(table + ":" + rowID + ":" + column)
}

// TenantRowAAD builds a versioned tenant-bound row-level AAD binding org_id, table name,
// primary row ID, and column name so encrypted secrets cannot be replayed across organizations.
func TenantRowAAD(orgID, table, rowID, column string) []byte {
	return []byte("v2:" + orgID + ":" + table + ":" + rowID + ":" + column)
}

// DeriveKey derives a domain-separated key of length bytes using stdlib crypto/hkdf (SHA-256).
func (v *Vault) DeriveKey(domain string, length int) ([]byte, error) {
	return v.deriveFromEntry(v.primary, domain, length)
}

// DeriveKeyByKID derives a domain-separated key from the key matching kid (primary or prev).
func (v *Vault) DeriveKeyByKID(kid, domain string, length int) ([]byte, error) {
	entry, ok := v.byID[kid]
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownKeyID, kid)
	}
	return v.deriveFromEntry(entry, domain, length)
}

func (v *Vault) deriveFromEntry(entry keyEntry, domain string, length int) ([]byte, error) {
	if strings.TrimSpace(domain) == "" {
		return nil, ErrEmptyDomain
	}
	if length <= 0 {
		return nil, errors.New("crypto: derived key length must be positive")
	}
	return hkdf.Key(sha256.New, entry.raw, hkdfSalt, domain, length)
}

// HMACSign computes an HMAC-SHA256 tag over data using the primary key derived for domain.
func (v *Vault) HMACSign(domain string, data []byte) ([]byte, error) {
	key, err := v.DeriveKey(domain, 32)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil), nil
}

// HMACVerify verifies tag against the primary key (and previous key if configured) for domain.
func (v *Vault) HMACVerify(domain string, data, tag []byte) bool {
	if len(tag) != sha256.Size {
		return false
	}
	entries := []keyEntry{v.primary}
	if v.prev != nil {
		entries = append(entries, *v.prev)
	}
	for _, entry := range entries {
		key, err := v.deriveFromEntry(entry, domain, 32)
		if err != nil {
			continue
		}
		mac := hmac.New(sha256.New, key)
		mac.Write(data)
		if subtle.ConstantTimeCompare(mac.Sum(nil), tag) == 1 {
			return true
		}
	}
	return false
}

// Encrypt encrypts plaintext under the HKDF-derived key for domain using AES-256-GCM
// with a randomly generated 96-bit nonce (cipher.NewGCMWithRandomNonce) and mandatory AAD.
// Output format: enc:v1:<kid>:<base64url>
func (v *Vault) Encrypt(domain string, plaintext, aad []byte) (string, error) {
	if len(aad) == 0 {
		return "", ErrEmptyAAD
	}
	key, err := v.DeriveKey(domain, 32)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return "", err
	}
	// NewGCMWithRandomNonce generates and prepends the 12-byte nonce when nonce == nil.
	sealed := aead.Seal(nil, nil, plaintext, aad)
	encoded := base64.RawURLEncoding.EncodeToString(sealed)
	return CiphertextPrefix + v.primary.id + ":" + encoded, nil
}

// EncryptSecret is a convenience wrapper encrypting under DomainSecrets ("secrets:v1").
func (v *Vault) EncryptSecret(plaintext, aad []byte) (string, error) {
	return v.Encrypt(DomainSecrets, plaintext, aad)
}

// Decrypt authenticates and decrypts an enc:v1:<kid>:<base64url> envelope with mandatory AAD.
// Supports both the primary key and FDBASE_MASTER_KEY_PREV for zero-downtime key rotation.
func (v *Vault) Decrypt(domain, ciphertext string, aad []byte) ([]byte, error) {
	if len(aad) == 0 {
		return nil, ErrEmptyAAD
	}
	kid, payload, err := parseEnvelope(ciphertext)
	if err != nil {
		return nil, err
	}
	key, err := v.DeriveKeyByKID(kid, domain, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	if len(payload) < aead.Overhead() {
		return nil, ErrInvalidCiphertext
	}
	plaintext, err := aead.Open(nil, nil, payload, aad)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDecryptFailed, err)
	}
	return plaintext, nil
}

// DecryptSecret is a convenience wrapper decrypting under DomainSecrets ("secrets:v1").
func (v *Vault) DecryptSecret(ciphertext string, aad []byte) ([]byte, error) {
	return v.Decrypt(DomainSecrets, ciphertext, aad)
}

// Reencrypt rotates an envelope encrypted under a previous key onto the active primary key.
// If ciphertext is already encrypted with the primary key, it returns (ciphertext, false, nil)
// after verifying it decrypts cleanly with aad.
func (v *Vault) Reencrypt(domain, ciphertext string, aad []byte) (string, bool, error) {
	if len(aad) == 0 {
		return "", false, ErrEmptyAAD
	}
	kid, _, err := parseEnvelope(ciphertext)
	if err != nil {
		return "", false, err
	}
	plaintext, err := v.Decrypt(domain, ciphertext, aad)
	if err != nil {
		return "", false, err
	}
	if kid == v.primary.id {
		return ciphertext, false, nil
	}
	rotated, err := v.Encrypt(domain, plaintext, aad)
	if err != nil {
		return "", false, err
	}
	return rotated, true, nil
}

// ParseMasterKey accepts a raw 32-byte slice, a 64-char hex string, or base64/base64url
// encoding that decodes to exactly 32 bytes.
func ParseMasterKey(input []byte) ([]byte, error) {
	if len(input) == MasterKeySize {
		out := make([]byte, MasterKeySize)
		copy(out, input)
		return out, nil
	}
	trimmed := strings.TrimSpace(string(input))
	if len(trimmed) == MasterKeySize*2 {
		if raw, err := hex.DecodeString(trimmed); err == nil && len(raw) == MasterKeySize {
			return raw, nil
		}
	}
	for _, enc := range []*base64.Encoding{
		base64.RawURLEncoding,
		base64.URLEncoding,
		base64.RawStdEncoding,
		base64.StdEncoding,
	} {
		if raw, err := enc.DecodeString(trimmed); err == nil && len(raw) == MasterKeySize {
			return raw, nil
		}
	}
	return nil, ErrInvalidMasterKey
}

func parseEnvelope(ciphertext string) (kid string, payload []byte, err error) {
	if !strings.HasPrefix(ciphertext, CiphertextPrefix) {
		return "", nil, ErrInvalidCiphertext
	}
	rest := strings.TrimPrefix(ciphertext, CiphertextPrefix)
	idx := strings.IndexByte(rest, ':')
	if idx <= 0 || idx >= len(rest)-1 {
		return "", nil, ErrInvalidCiphertext
	}
	kid = rest[:idx]
	b64 := rest[idx+1:]
	raw, err := base64.RawURLEncoding.DecodeString(b64)
	if err != nil || len(raw) == 0 {
		return "", nil, ErrInvalidCiphertext
	}
	return kid, raw, nil
}

func makeKeyEntry(raw []byte) keyEntry {
	copied := make([]byte, len(raw))
	copy(copied, raw)
	h := sha256.New()
	h.Write([]byte("fdbase:kid:v1:"))
	h.Write(copied)
	sum := h.Sum(nil)
	return keyEntry{
		id:  hex.EncodeToString(sum[:6]),
		raw: copied,
	}
}

func loadOrCreateKeyFile(path string) ([]byte, error) {
	if data, err := os.ReadFile(path); err == nil {
		return ParseMasterKey(data)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("crypto: read master key file: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("crypto: create master key dir: %w", err)
	}

	raw := make([]byte, MasterKeySize)
	if _, err := rand.Read(raw); err != nil {
		return nil, fmt.Errorf("crypto: generate random master key: %w", err)
	}

	// Atomically create with strict 0600 permissions; handle race if another process won.
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			data, readErr := os.ReadFile(path)
			if readErr != nil {
				return nil, fmt.Errorf("crypto: read existing master key file: %w", readErr)
			}
			return ParseMasterKey(data)
		}
		return nil, fmt.Errorf("crypto: create master key file: %w", err)
	}
	_, writeErr := f.Write(raw)
	syncErr := f.Sync()
	closeErr := f.Close()
	if writeErr != nil {
		_ = os.Remove(path)
		return nil, fmt.Errorf("crypto: write master key file: %w", writeErr)
	}
	if syncErr != nil {
		_ = os.Remove(path)
		return nil, fmt.Errorf("crypto: sync master key file: %w", syncErr)
	}
	if closeErr != nil {
		_ = os.Remove(path)
		return nil, fmt.Errorf("crypto: close master key file: %w", closeErr)
	}
	// Explicitly enforce 0600 in case umask interfered.
	_ = os.Chmod(path, 0o600)
	return raw, nil
}
