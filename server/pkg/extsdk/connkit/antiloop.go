package connkit

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// DefaultAntiLoopTTL bounds how long an outbound writeback hash suppresses matching inbound echoes.
const DefaultAntiLoopTTL = 5 * time.Minute

// AntiLoopKVStore is an optional durable store (e.g. backed by HostKV) for AntiLoopGuard so
// echo fingerprints survive sidecar restarts.
type AntiLoopKVStore interface {
	Get(ctx context.Context, key string) (string, bool, error)
	Set(ctx context.Context, key, val string, ttl time.Duration) error
}

// HostKVAntiLoopStore adapts wireclient.Client's host.kv.{get,set} to AntiLoopKVStore.
type HostKVAntiLoopStore struct {
	Client   *wireclient.Client
	RunToken string
	SpaceID  string
	Prefix   string
}

// Get retrieves an echo fingerprint from host.kv.get.
func (s *HostKVAntiLoopStore) Get(ctx context.Context, key string) (string, bool, error) {
	if s == nil || s.Client == nil {
		return "", false, nil
	}
	res, err := s.Client.HostKVGet(ctx, extsdk.WireHostKVParams{
		RunToken: s.RunToken,
		SpaceID:  s.SpaceID,
		Key:      s.Prefix + key,
	})
	if err != nil || res == nil || !res.Found {
		return "", false, err
	}
	b, err := base64.StdEncoding.DecodeString(res.ValueB64)
	if err != nil {
		return "", false, err
	}
	return string(b), true, nil
}

// Set persists an echo fingerprint via host.kv.set.
func (s *HostKVAntiLoopStore) Set(ctx context.Context, key, val string, ttl time.Duration) error {
	if s == nil || s.Client == nil {
		return nil
	}
	_, err := s.Client.HostKVSet(ctx, extsdk.WireHostKVParams{
		RunToken: s.RunToken,
		SpaceID:  s.SpaceID,
		Key:      s.Prefix + key,
		ValueB64: base64.StdEncoding.EncodeToString([]byte(val)),
		TTLSec:   int64(ttl.Seconds()),
	})
	return err
}

type antiLoopEntry struct {
	hash      string
	expiresAt time.Time
}

// AntiLoopGuard suppresses bidirectional sync webhook echoes using TTL + canonical SHA-256
// hashes of writable fields, replacing permanent Markdown `<!-- fdb:... -->` origin tags.
//
// Properties:
//   - Suppresses BOTH body and field-only (status/assignee/labels) FDBase writeback echoes.
//   - NEVER blackholes subsequent human edits: any edit changing any writable field produces
//     a different SHA-256 hash and passes immediately, and entries expire cleanly after TTL.
type AntiLoopGuard struct {
	mu         sync.Mutex
	ttl        time.Duration
	maxEntries int
	entries    map[string]antiLoopEntry
	store      AntiLoopKVStore
	now        func() time.Time
}

// AntiLoopConfig configures AntiLoopGuard.
type AntiLoopConfig struct {
	TTL        time.Duration
	MaxEntries int
	Store      AntiLoopKVStore
	Now        func() time.Time
}

// NewAntiLoopGuard constructs a bounded TTL + field-hash AntiLoopGuard.
func NewAntiLoopGuard(cfg AntiLoopConfig) *AntiLoopGuard {
	if cfg.TTL <= 0 {
		cfg.TTL = DefaultAntiLoopTTL
	}
	if cfg.MaxEntries <= 0 {
		cfg.MaxEntries = 4096
	}
	if cfg.Now == nil {
		cfg.Now = func() time.Time { return time.Now().UTC() }
	}
	return &AntiLoopGuard{
		ttl:        cfg.TTL,
		maxEntries: cfg.MaxEntries,
		entries:    make(map[string]antiLoopEntry),
		store:      cfg.Store,
		now:        cfg.Now,
	}
}

// CanonicalFieldHash produces a deterministic lowercase hex SHA-256 digest of writable fields.
// Go's encoding/json deterministically sorts all map keys recursively.
func CanonicalFieldHash(fields map[string]any) string {
	b, _ := json.Marshal(fields)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// RecordOutbound records the writable-field fingerprint of an FDBase writeback for externalID.
func (g *AntiLoopGuard) RecordOutbound(ctx context.Context, externalID string, writableFields map[string]any) (string, error) {
	id := strings.TrimSpace(externalID)
	if id == "" {
		return "", errors.New("connkit: externalID is required")
	}
	h := CanonicalFieldHash(writableFields)
	now := g.now()

	g.mu.Lock()
	g.evictExpiredLocked(now)
	if len(g.entries) >= g.maxEntries {
		// Evict oldest expiring entry.
		var oldestKey string
		var oldestExp time.Time
		for k, v := range g.entries {
			if oldestKey == "" || v.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = v.expiresAt
			}
		}
		if oldestKey != "" {
			delete(g.entries, oldestKey)
		}
	}
	g.entries[id] = antiLoopEntry{hash: h, expiresAt: now.Add(g.ttl)}
	g.mu.Unlock()

	if g.store != nil {
		if err := g.store.Set(ctx, id, h, g.ttl); err != nil {
			return h, err
		}
	}
	return h, nil
}

// ShouldSuppressInbound reports whether an incoming webhook/poll snapshot matches an unexpired
// outbound writeback fingerprint for externalID (meaning it is a true echo, NOT a human edit).
func (g *AntiLoopGuard) ShouldSuppressInbound(ctx context.Context, externalID string, inboundWritableFields map[string]any) bool {
	id := strings.TrimSpace(externalID)
	if id == "" {
		return false
	}
	gotHash := CanonicalFieldHash(inboundWritableFields)
	now := g.now()

	g.mu.Lock()
	entry, ok := g.entries[id]
	if ok && now.After(entry.expiresAt) {
		delete(g.entries, id)
		ok = false
	}
	g.mu.Unlock()

	if ok {
		return entry.hash == gotHash
	}
	if g.store != nil {
		if stored, found, err := g.store.Get(ctx, id); err == nil && found && stored == gotHash {
			return true
		}
	}
	return false
}

func (g *AntiLoopGuard) evictExpiredLocked(now time.Time) {
	for k, v := range g.entries {
		if now.After(v.expiresAt) {
			delete(g.entries, k)
		}
	}
}

// --- HITL ApprovalID + Idempotency Writeback Guard ---

// WritebackGuard enforces mandatory HITL ApprovalID verification and bounded TTL idempotency
// deduplication on connector writeback operations.
type WritebackGuard struct {
	mu              sync.Mutex
	requireApproval bool
	ttl             time.Duration
	maxEntries      int
	seen            map[string]writebackCacheEntry
	now             func() time.Time
}

type writebackCacheEntry struct {
	resp      *extsdk.WritebackResponse
	expiresAt time.Time
}

// WritebackGuardConfig configures WritebackGuard.
type WritebackGuardConfig struct {
	RequireApproval bool // Default true when constructed via NewWritebackGuard
	TTL             time.Duration
	MaxEntries      int
	Now             func() time.Time
}

// NewWritebackGuard creates a HITL approval + idempotency guard for connector writebacks.
func NewWritebackGuard(cfg WritebackGuardConfig) *WritebackGuard {
	if cfg.TTL <= 0 {
		cfg.TTL = 15 * time.Minute
	}
	if cfg.MaxEntries <= 0 {
		cfg.MaxEntries = 2048
	}
	if cfg.Now == nil {
		cfg.Now = func() time.Time { return time.Now().UTC() }
	}
	return &WritebackGuard{
		requireApproval: cfg.RequireApproval,
		ttl:             cfg.TTL,
		maxEntries:      cfg.MaxEntries,
		seen:            make(map[string]writebackCacheEntry),
		now:             cfg.Now,
	}
}

// Execute validates ApprovalID and idempotency before invoking fn, caching successful results
// so retries with the same IdempotencyKey never duplicate upstream mutations.
func (w *WritebackGuard) Execute(
	ctx context.Context,
	req extsdk.WritebackRequest,
	fn func(ctx context.Context, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error),
) (*extsdk.WritebackResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, err
	}
	if w.requireApproval && strings.TrimSpace(req.ApprovalID) == "" {
		return nil, errors.New("connkit: writeback requires non-empty approval_id (HITL gate)")
	}
	idemKey := strings.TrimSpace(req.RequestID)
	if idemKey == "" {
		return nil, errors.New("connkit: writeback requires non-empty request_id (idempotency key)")
	}

	now := w.now()
	w.mu.Lock()
	if cached, ok := w.seen[idemKey]; ok {
		if now.Before(cached.expiresAt) {
			cp := *cached.resp
			w.mu.Unlock()
			return &cp, nil
		}
		delete(w.seen, idemKey)
	}
	w.mu.Unlock()

	resp, err := fn(ctx, req)
	if err != nil {
		return nil, err
	}
	if resp == nil {
		return nil, errors.New("connkit: writeback handler returned nil response")
	}

	w.mu.Lock()
	if len(w.seen) >= w.maxEntries {
		for k, v := range w.seen {
			if now.After(v.expiresAt) {
				delete(w.seen, k)
			}
		}
		if len(w.seen) >= w.maxEntries {
			for k := range w.seen {
				delete(w.seen, k)
				break
			}
		}
	}
	cp := *resp
	w.seen[idemKey] = writebackCacheEntry{resp: &cp, expiresAt: now.Add(w.ttl)}
	w.mu.Unlock()
	return resp, nil
}

// --- Streaming CAS Attachment Uploader ---

// DefaultMaxAttachmentBytes caps a single streamed attachment download/upload (64 MiB).
const DefaultMaxAttachmentBytes int64 = 64 << 20

// CASAttachmentUploader downloads authenticated upstream attachments via a netsec-hardened
// HTTP client and uploads them directly into FDBase L2-CAS-01 without exposing upstream OAuth2
// credentials to the host or buffering unbounded payloads in memory.
type CASAttachmentUploader struct {
	HTTPClient *http.Client
	CAS        *wireclient.CASClient
	MaxBytes   int64
}

// UploadFromURL streams sourceURL (with optional upstream auth headers) into L2-CAS-01.
// If expectedSHA256 is already known (e.g. from upstream metadata), it checks CAS Head first
// for zero-transfer deduplication and streams directly through io.Pipe with O(1) RAM.
// When expectedSHA256 is empty, it hashes via a bounded temporary spool reader or buffer <= MaxBytes.
func (u *CASAttachmentUploader) UploadFromURL(
	ctx context.Context,
	orgID, spaceSlug, sourceURL, filename, mimeType, expectedSHA256 string,
	upstreamHeaders map[string]string,
) (extsdk.ConnectorAttachmentRef, error) {
	if u == nil || u.HTTPClient == nil || u.CAS == nil {
		return extsdk.ConnectorAttachmentRef{}, errors.New("connkit: CASAttachmentUploader requires HTTPClient and CAS")
	}
	maxBytes := u.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxAttachmentBytes
	}
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	knownHash := strings.ToLower(strings.TrimSpace(expectedSHA256))
	if len(knownHash) == sha256.Size*2 {
		if st, err := u.CAS.Head(ctx, orgID, knownHash); err == nil && st.Exists {
			return extsdk.ConnectorAttachmentRef{
				URI:       fmt.Sprintf("fdb://%s/vfs/cas/%s", spaceSlug, knownHash),
				Filename:  filename,
				MimeType:  mimeType,
				SizeBytes: st.SizeBytes,
				SHA256:    knownHash,
			}, nil
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, sourceURL, nil)
	if err != nil {
		return extsdk.ConnectorAttachmentRef{}, err
	}
	for k, v := range upstreamHeaders {
		req.Header.Set(k, v)
	}
	resp, err := u.HTTPClient.Do(req)
	if err != nil {
		return extsdk.ConnectorAttachmentRef{}, fmt.Errorf("connkit: fetch attachment: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return extsdk.ConnectorAttachmentRef{}, fmt.Errorf("connkit: fetch attachment HTTP %d", resp.StatusCode)
	}
	if ct := strings.TrimSpace(resp.Header.Get("Content-Type")); ct != "" && mimeType == "application/octet-stream" {
		if idx := strings.IndexByte(ct, ';'); idx > 0 {
			ct = strings.TrimSpace(ct[:idx])
		}
		mimeType = ct
	}

	if len(knownHash) == sha256.Size*2 {
		// Pure streaming O(1) memory path when upstream provides SHA-256!
		n, err := u.CAS.Put(ctx, orgID, knownHash, mimeType, io.LimitReader(resp.Body, maxBytes+1))
		if err != nil {
			return extsdk.ConnectorAttachmentRef{}, err
		}
		return extsdk.ConnectorAttachmentRef{
			URI:       fmt.Sprintf("fdb://%s/vfs/cas/%s", spaceSlug, knownHash),
			Filename:  filename,
			MimeType:  mimeType,
			SizeBytes: n,
			SHA256:    knownHash,
		}, nil
	}

	// Unknown upstream digest: read bounded payload up to maxBytes, compute SHA-256, check Head, then Put.
	limited := io.LimitReader(resp.Body, maxBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return extsdk.ConnectorAttachmentRef{}, fmt.Errorf("connkit: read attachment stream: %w", err)
	}
	if int64(len(data)) > maxBytes {
		return extsdk.ConnectorAttachmentRef{}, fmt.Errorf("connkit: attachment exceeds limit %d bytes", maxBytes)
	}
	sum := sha256.Sum256(data)
	hexSum := hex.EncodeToString(sum[:])

	if st, err := u.CAS.Head(ctx, orgID, hexSum); err == nil && st.Exists {
		return extsdk.ConnectorAttachmentRef{
			URI:       fmt.Sprintf("fdb://%s/vfs/cas/%s", spaceSlug, hexSum),
			Filename:  filename,
			MimeType:  mimeType,
			SizeBytes: int64(len(data)),
			SHA256:    hexSum,
		}, nil
	}

	if _, err := u.CAS.Put(ctx, orgID, hexSum, mimeType, bytes.NewReader(data)); err != nil {
		return extsdk.ConnectorAttachmentRef{}, err
	}
	return extsdk.ConnectorAttachmentRef{
		URI:       fmt.Sprintf("fdb://%s/vfs/cas/%s", spaceSlug, hexSum),
		Filename:  filename,
		MimeType:  mimeType,
		SizeBytes: int64(len(data)),
		SHA256:    hexSum,
	}, nil
}
