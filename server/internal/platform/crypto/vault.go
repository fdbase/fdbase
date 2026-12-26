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
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const (
	// MasterKeySize is the required length of AES-256 / HKDF root key material (32 bytes).
	MasterKeySize = 32

	// MasterKeyFilename is the auto-generated key file stored inside DataDir with 0600 permissions.
	MasterKeyFilename = ".master.key"

	// CiphertextPrefix identifies v1 AES-256-GCM random-nonce envelopes.
	CiphertextPrefix = "enc:v1:"

	// Standard HKDF derivation domains defined by FDBase architecture.
	DomainSecrets          = "secrets:v1"
	DomainAppHMAC          = "app-hmac:v1"
	DomainRunToken         = "run-token:v1"
	DomainScopedFileTicket = "scoped-file-ticket:v1"
	DomainCollabTicket     = "collab-ticket:v1"
)

var (
	ErrEmptyAAD          = errors.New("crypto: row-level AAD is required and must not be empty")
	ErrEmptyDomain       = errors.New("crypto: HKDF domain must not be empty")
	ErrInvalidMasterKey  = errors.New("crypto: master key must decode to 32 bytes")
	ErrInsecureMasterKey = errors.New("crypto: master key file must be a regular 0600 file (no symlinks)")
	ErrInvalidCiphertext = errors.New("crypto: malformed ciphertext envelope")
	ErrUnknownKeyID      = errors.New("crypto: unknown key id")
	ErrDecryptFailed     = errors.New("crypto: authentication failed (bad key, ciphertext, or AAD)")
	ErrMissingKeySource  = errors.New("crypto: either MasterKey or DataDir must be provided")

	hkdfSalt = []byte("fdbase:hkdf:v1")

	activeMasterKeyFPMu sync.RWMutex
	activeMasterKeyFPs  = make(map[[sha256.Size]byte]struct{})
)

type keyEntry struct {
	id  string
	raw []byte
}

const (
	maxDerivedCacheEntries = 256
	maxPooledVaultBufBytes = 64 << 10
)

type derivedCacheKey struct {
	kid    string
	domain string
}

type derivedCacheEntry struct {
	key  [MasterKeySize]byte
	aead cipher.AEAD
}

var vaultBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 0, 512)
		return &b
	},
}

func getVaultBuf(minCap int) *[]byte {
	bp := vaultBufPool.Get().(*[]byte)
	if cap(*bp) < minCap {
		*bp = make([]byte, 0, minCap)
	} else {
		*bp = (*bp)[:0]
	}
	return bp
}

func putVaultBuf(bp *[]byte) {
	if bp == nil {
		return
	}
	// Wipe the full backing array up to cap(*bp) (not just len(*bp), which may remain 0
	// when callers write via a local reslice such as (*bp)[:n]) before pooling or dropping.
	clear((*bp)[:cap(*bp)])
	if cap(*bp) > maxPooledVaultBufBytes {
		return
	}
	*bp = (*bp)[:0]
	vaultBufPool.Put(bp)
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

	cacheMu sync.RWMutex
	cache   map[derivedCacheKey]*derivedCacheEntry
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
		cache: make(map[derivedCacheKey]*derivedCacheEntry, 8),
	}

	registerMasterKeyFingerprint(primaryRaw)
	if prevStr != "" {
		prevRaw, err := ParseMasterKey([]byte(prevStr))
		if err != nil {
			return nil, fmt.Errorf("previous key: %w", err)
		}
		registerMasterKeyFingerprint(prevRaw)
		prev := makeKeyEntry(prevRaw)
		if prev.id != primary.id {
			v.prev = &prev
			v.byID[prev.id] = prev
		}
	}

	if !cfg.DisableEnv {
		ScrubMasterKeyEnv()
	}

	return v, nil
}

// ScrubMasterKeyEnv removes FDBASE_MASTER_KEY* environment variables from the current process
// environment block after Vault/Config initialization so ambient subprocess or diagnostic dumps
// can never read raw root key material from os.Environ().
func ScrubMasterKeyEnv() {
	_ = os.Unsetenv("FDBASE_MASTER_KEY")
	_ = os.Unsetenv("FDBASE_MASTER_KEY_PREV")
	for _, kv := range os.Environ() {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k := kv[:eq]
		if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(k)), "FDBASE_MASTER_KEY") {
			_ = os.Unsetenv(k)
		}
	}
}

func masterKeyFingerprint(raw []byte) [sha256.Size]byte {
	h := sha256.New()
	_, _ = h.Write([]byte("fdbase:mk-fp:v1:"))
	_, _ = h.Write(raw)
	var out [sha256.Size]byte
	h.Sum(out[:0])
	return out
}

func registerMasterKeyFingerprint(raw []byte) {
	if len(raw) != MasterKeySize {
		return
	}
	fp := masterKeyFingerprint(raw)
	activeMasterKeyFPMu.Lock()
	activeMasterKeyFPs[fp] = struct{}{}
	activeMasterKeyFPMu.Unlock()
}

// RegisterMasterKeyMaterial records one-way SHA-256 fingerprints for any valid 32-byte master
// key material so child-process environment scrubbers detect leaks across all encodings.
func RegisterMasterKeyMaterial(keyOrEncoded string) {
	trimmed := strings.TrimSpace(keyOrEncoded)
	if trimmed == "" {
		return
	}
	if raw, err := ParseMasterKey([]byte(trimmed)); err == nil {
		registerMasterKeyFingerprint(raw)
	}
}

// ContainsMasterKeyMaterial reports whether candidate leaks either an explicitly supplied
// master-key string (in any raw/hex/base64/base64url encoding) or any master key loaded by
// Vault during this process lifetime (including file-backed <DataDir>/.master.key startups).
func ContainsMasterKeyMaterial(candidate string, extraKeys ...string) bool {
	if candidate == "" {
		return false
	}
	extraFPs := make(map[[sha256.Size]byte]struct{}, len(extraKeys))
	for _, ek := range extraKeys {
		ekTrim := strings.TrimSpace(ek)
		if ekTrim == "" {
			continue
		}
		if strings.Contains(candidate, ekTrim) {
			return true
		}
		if raw, err := ParseMasterKey([]byte(ekTrim)); err == nil {
			extraFPs[masterKeyFingerprint(raw)] = struct{}{}
			for _, encVariant := range masterKeyEncodingVariants(raw) {
				if encVariant != "" && strings.Contains(candidate, encVariant) {
					return true
				}
			}
		}
	}

	activeMasterKeyFPMu.RLock()
	hasActive := len(activeMasterKeyFPs) > 0
	activeMasterKeyFPMu.RUnlock()
	if !hasActive && len(extraFPs) == 0 {
		return false
	}

	matchesFP := func(raw []byte) bool {
		if len(raw) != MasterKeySize {
			return false
		}
		fp := masterKeyFingerprint(raw)
		if _, ok := extraFPs[fp]; ok {
			return true
		}
		activeMasterKeyFPMu.RLock()
		_, ok := activeMasterKeyFPs[fp]
		activeMasterKeyFPMu.RUnlock()
		return ok
	}

	// 1. Direct check on trimmed candidate and raw 32-byte sliding window.
	if raw, err := ParseMasterKey([]byte(candidate)); err == nil && matchesFP(raw) {
		return true
	}
	if len(candidate) >= MasterKeySize {
		rawBytes := []byte(candidate)
		for i := 0; i+MasterKeySize <= len(rawBytes); i++ {
			if matchesFP(rawBytes[i : i+MasterKeySize]) {
				return true
			}
		}
	}
	// 2. Scan 64-char hex windows and 43/44-char base64/base64url windows inside candidate
	//    (catches keys embedded inside URLs, JSON payloads, or flags like "--key=<hex>").
	if len(candidate) >= 64 {
		for i := 0; i+64 <= len(candidate); i++ {
			sub := candidate[i : i+64]
			if isHexWindow(sub) {
				if raw, err := hex.DecodeString(sub); err == nil && matchesFP(raw) {
					return true
				}
			}
		}
	}
	for _, winLen := range []int{44, 43} {
		if len(candidate) < winLen {
			continue
		}
		for i := 0; i+winLen <= len(candidate); i++ {
			sub := candidate[i : i+winLen]
			for _, enc := range []*base64.Encoding{
				base64.RawURLEncoding,
				base64.URLEncoding,
				base64.RawStdEncoding,
				base64.StdEncoding,
			} {
				if raw, err := enc.DecodeString(sub); err == nil && matchesFP(raw) {
					return true
				}
			}
		}
	}
	return false
}

func masterKeyEncodingVariants(raw []byte) []string {
	if len(raw) != MasterKeySize {
		return nil
	}
	hexLower := hex.EncodeToString(raw)
	return []string{
		string(raw),
		hexLower,
		strings.ToUpper(hexLower),
		base64.StdEncoding.EncodeToString(raw),
		base64.RawStdEncoding.EncodeToString(raw),
		base64.URLEncoding.EncodeToString(raw),
		base64.RawURLEncoding.EncodeToString(raw),
	}
}

func isHexWindow(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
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
	buf := make([]byte, len(table)+1+len(rowID)+1+len(column))
	n := copy(buf, table)
	buf[n] = ':'
	n++
	n += copy(buf[n:], rowID)
	buf[n] = ':'
	n++
	copy(buf[n:], column)
	return buf
}

// TenantRowAAD builds a versioned tenant-bound row-level AAD binding org_id, table name,
// primary row ID, and column name so encrypted secrets cannot be replayed across organizations.
func TenantRowAAD(orgID, table, rowID, column string) []byte {
	buf := make([]byte, 3+len(orgID)+1+len(table)+1+len(rowID)+1+len(column))
	n := copy(buf, "v2:")
	n += copy(buf[n:], orgID)
	buf[n] = ':'
	n++
	n += copy(buf[n:], table)
	buf[n] = ':'
	n++
	n += copy(buf[n:], rowID)
	buf[n] = ':'
	n++
	copy(buf[n:], column)
	return buf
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

func (v *Vault) getOrDerive32(entry keyEntry, domain string) (*derivedCacheEntry, error) {
	if strings.TrimSpace(domain) == "" {
		return nil, ErrEmptyDomain
	}
	ck := derivedCacheKey{kid: entry.id, domain: domain}
	v.cacheMu.RLock()
	ce := v.cache[ck]
	v.cacheMu.RUnlock()
	if ce != nil {
		return ce, nil
	}

	rawKey, err := hkdf.Key(sha256.New, entry.raw, hkdfSalt, domain, MasterKeySize)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(rawKey)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	created := &derivedCacheEntry{aead: aead}
	copy(created.key[:], rawKey)

	v.cacheMu.Lock()
	if v.cache == nil {
		v.cache = make(map[derivedCacheKey]*derivedCacheEntry, 8)
	}
	if existing := v.cache[ck]; existing != nil {
		v.cacheMu.Unlock()
		return existing, nil
	}
	if len(v.cache) < maxDerivedCacheEntries {
		v.cache[ck] = created
	}
	v.cacheMu.Unlock()
	return created, nil
}

func (v *Vault) deriveFromEntry(entry keyEntry, domain string, length int) ([]byte, error) {
	if strings.TrimSpace(domain) == "" {
		return nil, ErrEmptyDomain
	}
	if length <= 0 {
		return nil, errors.New("crypto: derived key length must be positive")
	}
	if length == MasterKeySize {
		ce, err := v.getOrDerive32(entry, domain)
		if err != nil {
			return nil, err
		}
		out := make([]byte, MasterKeySize)
		copy(out, ce.key[:])
		return out, nil
	}
	return hkdf.Key(sha256.New, entry.raw, hkdfSalt, domain, length)
}

// HMACSign computes an HMAC-SHA256 tag over data using the primary key derived for domain.
func (v *Vault) HMACSign(domain string, data []byte) ([]byte, error) {
	ce, err := v.getOrDerive32(v.primary, domain)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, ce.key[:])
	mac.Write(data)
	return mac.Sum(nil), nil
}

// HMACVerify verifies tag against the primary key (and previous key if configured) for domain.
func (v *Vault) HMACVerify(domain string, data, tag []byte) bool {
	if len(tag) != sha256.Size {
		return false
	}
	if v.hmacVerifyEntry(v.primary, domain, data, tag) {
		return true
	}
	if v.prev != nil && v.hmacVerifyEntry(*v.prev, domain, data, tag) {
		return true
	}
	return false
}

func (v *Vault) hmacVerifyEntry(entry keyEntry, domain string, data, tag []byte) bool {
	ce, err := v.getOrDerive32(entry, domain)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, ce.key[:])
	mac.Write(data)
	var sum [sha256.Size]byte
	return subtle.ConstantTimeCompare(mac.Sum(sum[:0]), tag) == 1
}

// Encrypt encrypts plaintext under the HKDF-derived key for domain using AES-256-GCM
// with a randomly generated 96-bit nonce (cipher.NewGCMWithRandomNonce) and mandatory AAD.
// Output format: enc:v1:<kid>:<base64url>
func (v *Vault) Encrypt(domain string, plaintext, aad []byte) (string, error) {
	if len(aad) == 0 {
		return "", ErrEmptyAAD
	}
	ce, err := v.getOrDerive32(v.primary, domain)
	if err != nil {
		return "", err
	}
	// NewGCMWithRandomNonce generates and prepends the 12-byte nonce when nonce == nil.
	sealedCap := len(plaintext) + ce.aead.Overhead()
	sealedBP := getVaultBuf(sealedCap)
	sealed := ce.aead.Seal((*sealedBP)[:0], nil, plaintext, aad)
	*sealedBP = sealed

	encLen := base64.RawURLEncoding.EncodedLen(len(sealed))
	totalLen := len(CiphertextPrefix) + len(v.primary.id) + 1 + encLen
	outBP := getVaultBuf(totalLen)
	out := (*outBP)[:totalLen]
	n := copy(out, CiphertextPrefix)
	n += copy(out[n:], v.primary.id)
	out[n] = ':'
	n++
	base64.RawURLEncoding.Encode(out[n:], sealed)
	result := string(out)

	putVaultBuf(outBP)
	putVaultBuf(sealedBP)
	return result, nil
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
	kid, b64, err := splitEnvelope(ciphertext)
	if err != nil {
		return nil, err
	}
	maxDecoded := base64.RawURLEncoding.DecodedLen(len(b64))
	bufBP := getVaultBuf(maxDecoded)
	defer putVaultBuf(bufBP)
	raw := (*bufBP)[:maxDecoded]
	n, decErr := base64.RawURLEncoding.Decode(raw, []byte(b64))
	if decErr != nil || n == 0 {
		return nil, ErrInvalidCiphertext
	}
	payload := raw[:n]

	entry, ok := v.byID[kid]
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownKeyID, kid)
	}
	ce, err := v.getOrDerive32(entry, domain)
	if err != nil {
		return nil, err
	}
	if len(payload) < ce.aead.Overhead() {
		return nil, ErrInvalidCiphertext
	}
	plaintext, err := ce.aead.Open(nil, nil, payload, aad)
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
	kid, _, err := splitEnvelope(ciphertext)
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

func splitEnvelope(ciphertext string) (kid, b64 string, err error) {
	if !strings.HasPrefix(ciphertext, CiphertextPrefix) {
		return "", "", ErrInvalidCiphertext
	}
	rest := ciphertext[len(CiphertextPrefix):]
	idx := strings.IndexByte(rest, ':')
	if idx <= 0 || idx >= len(rest)-1 {
		return "", "", ErrInvalidCiphertext
	}
	return rest[:idx], rest[idx+1:], nil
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

func readVerifiedKeyFile(path string) ([]byte, error) {
	dir := filepath.Dir(path)
	base := filepath.Base(path)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	linfo, err := root.Lstat(base)
	if err != nil {
		return nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: %s is not a regular file", ErrInsecureMasterKey, base)
	}
	if perm := linfo.Mode().Perm(); perm&0o077 != 0 {
		return nil, fmt.Errorf("%w: %s has overly permissive mode %04o (want 0600)", ErrInsecureMasterKey, base, perm)
	}

	f, err := root.Open(base)
	if err != nil {
		return nil, fmt.Errorf("crypto: open master key file: %w", err)
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("crypto: stat master key file: %w", err)
	}
	if !finfo.Mode().IsRegular() || finfo.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%w: %s mode changed to %04o", ErrInsecureMasterKey, base, finfo.Mode().Perm())
	}

	data, err := io.ReadAll(io.LimitReader(f, 4096))
	if err != nil {
		return nil, fmt.Errorf("crypto: read master key file: %w", err)
	}
	return ParseMasterKey(data)
}

func loadOrCreateKeyFile(path string) ([]byte, error) {
	if key, err := readVerifiedKeyFile(path); err == nil {
		return key, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("crypto: create master key dir: %w", err)
	}

	raw := make([]byte, MasterKeySize)
	if _, err := rand.Read(raw); err != nil {
		return nil, fmt.Errorf("crypto: generate random master key: %w", err)
	}

	// Write complete 32-byte key to a 0600 temp file, fsync, and publish atomically via os.Link
	// so concurrent HA replicas NEVER observe a 0-byte or partial .master.key.
	tmp, err := os.CreateTemp(dir, ".master.key.tmp-*")
	if err != nil {
		return nil, fmt.Errorf("crypto: create temp master key file: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return nil, fmt.Errorf("crypto: chmod temp master key file: %w", err)
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return nil, fmt.Errorf("crypto: write temp master key file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return nil, fmt.Errorf("crypto: sync temp master key file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return nil, fmt.Errorf("crypto: close temp master key file: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		return nil, fmt.Errorf("crypto: enforce 0600 on temp master key file: %w", err)
	}

	if err := os.Link(tmpPath, path); err != nil {
		if errors.Is(err, os.ErrExist) {
			// Another HA node atomically published a complete 0600 .master.key first.
			return readVerifiedKeyFile(path)
		}
		return nil, fmt.Errorf("crypto: publish master key file: %w", err)
	}
	return raw, nil
}
