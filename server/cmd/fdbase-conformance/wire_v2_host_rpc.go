package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- Check 5: host.kv.{get,set,delete} ---

type conformanceKVHarness struct {
	tokens map[string]wireV2TokenClaims
	store  map[string][]byte
}

func newConformanceKVHarness(tokens map[string]wireV2TokenClaims) *conformanceKVHarness {
	return &conformanceKVHarness{tokens: tokens, store: make(map[string][]byte)}
}

func wireV2ScopedKVKey(scopeKey, key string) (string, error) {
	key = strings.TrimSpace(key)
	if key == "" || len(key) > wireV2MaxKVKeyLen || strings.IndexByte(key, 0) >= 0 {
		return "", errors.New("invalid kv key")
	}
	scopeKey = strings.TrimSpace(scopeKey)
	if scopeKey == "" {
		return key, nil
	}
	if len(scopeKey) > wireV2MaxKVScopeKeyLen || strings.Contains(scopeKey, "..") || strings.IndexByte(scopeKey, 0) >= 0 {
		return "", errors.New("invalid kv scope_key")
	}
	return scopeKey + ":" + key, nil
}

func (h *conformanceKVHarness) tenantKey(orgID, spaceID, slug, fullKey string) string {
	return orgID + "\x00" + spaceID + "\x00" + slug + "\x00" + fullKey
}

func (h *conformanceKVHarness) set(slug string, p extsdk.WireHostKVParams) (*extsdk.WireHostKVResult, error) {
	claims, spaceID, err := wireV2VerifyTokenScope(h.tokens, p.RunToken, p.SpaceID, "host:kv")
	if err != nil {
		return nil, err
	}
	fullKey, err := wireV2ScopedKVKey(p.ScopeKey, p.Key)
	if err != nil {
		return nil, err
	}
	if p.TTLSec < 0 {
		return nil, errors.New("ttl_sec must be >= 0")
	}
	if base64.StdEncoding.DecodedLen(len(p.ValueB64)) > extsdk.WireMaxKVValueBytes+3 {
		return nil, fmt.Errorf("kv value exceeds %d bytes limit", extsdk.WireMaxKVValueBytes)
	}
	val, err := base64.StdEncoding.DecodeString(p.ValueB64)
	if err != nil {
		return nil, errors.New("value_b64 must be valid base64")
	}
	if len(val) > extsdk.WireMaxKVValueBytes {
		return nil, fmt.Errorf("kv value %d bytes exceeds %d bytes limit", len(val), extsdk.WireMaxKVValueBytes)
	}
	h.store[h.tenantKey(claims.OrgID, spaceID, slug, fullKey)] = val
	now := time.Now().UTC()
	return &extsdk.WireHostKVResult{Found: true, Key: strings.TrimSpace(p.Key), SizeBytes: len(val), UpdatedAt: &now}, nil
}

func (h *conformanceKVHarness) get(slug string, p extsdk.WireHostKVParams) (*extsdk.WireHostKVResult, error) {
	claims, spaceID, err := wireV2VerifyTokenScope(h.tokens, p.RunToken, p.SpaceID, "host:kv")
	if err != nil {
		return nil, err
	}
	fullKey, err := wireV2ScopedKVKey(p.ScopeKey, p.Key)
	if err != nil {
		return nil, err
	}
	val, ok := h.store[h.tenantKey(claims.OrgID, spaceID, slug, fullKey)]
	if !ok {
		return &extsdk.WireHostKVResult{Found: false, Key: strings.TrimSpace(p.Key)}, nil
	}
	return &extsdk.WireHostKVResult{
		Found:     true,
		Key:       strings.TrimSpace(p.Key),
		ValueB64:  base64.StdEncoding.EncodeToString(val),
		SizeBytes: len(val),
	}, nil
}

func (h *conformanceKVHarness) del(slug string, p extsdk.WireHostKVParams) (*extsdk.WireHostKVResult, error) {
	claims, spaceID, err := wireV2VerifyTokenScope(h.tokens, p.RunToken, p.SpaceID, "host:kv")
	if err != nil {
		return nil, err
	}
	fullKey, err := wireV2ScopedKVKey(p.ScopeKey, p.Key)
	if err != nil {
		return nil, err
	}
	tk := h.tenantKey(claims.OrgID, spaceID, slug, fullKey)
	_, ok := h.store[tk]
	delete(h.store, tk)
	return &extsdk.WireHostKVResult{Deleted: ok, Key: strings.TrimSpace(p.Key)}, nil
}

func runWireV2HostKVCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.host_kv",
		Category: "wire_v2",
		Name:     "host.kv.{get,set,delete} Tenant/Space/Plugin Isolation & 1 MiB Ceiling",
		Required: true,
	}

	h := newConformanceKVHarness(wireV2StandardTokens())
	const pluginA = "ext-dify-runtime"
	const pluginB = "ext-other"

	// 1. Happy path + exact 1 MiB boundary.
	buf := bytes.Repeat([]byte("K"), extsdk.WireMaxKVValueBytes+1)
	exactB64 := base64.StdEncoding.EncodeToString(buf[:extsdk.WireMaxKVValueBytes])
	if setRes, err := h.set(pluginA, extsdk.WireHostKVParams{
		RunToken: "tok-org1-sp1-all",
		ScopeKey: "tool-a",
		Key:      "cursor",
		ValueB64: exactB64,
		TTLSec:   300,
	}); err != nil || setRes.SizeBytes != extsdk.WireMaxKVValueBytes {
		return failContractCheck(res, start, "exact 1 MiB host.kv.set failed: res=%+v err=%v", setRes, err)
	}
	getRes, err := h.get(pluginA, extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", ScopeKey: "tool-a", Key: "cursor"})
	if err != nil || !getRes.Found || getRes.SizeBytes != extsdk.WireMaxKVValueBytes {
		return failContractCheck(res, start, "host.kv.get mismatch: res=%+v err=%v", getRes, err)
	}

	// 2. Strict tenant / space / plugin isolation: cross-org, cross-space, cross-plugin MUST NOT see or delete.
	isolationProbes := []struct {
		name  string
		slug  string
		token string
	}{
		{"cross-org", pluginA, "tok-org2-sp1-all"},
		{"cross-space", pluginA, "tok-org1-sp2-all"},
		{"cross-plugin", pluginB, "tok-org1-sp1-all"},
	}
	for _, pr := range isolationProbes {
		got, err := h.get(pr.slug, extsdk.WireHostKVParams{RunToken: pr.token, ScopeKey: "tool-a", Key: "cursor"})
		if err != nil || got.Found {
			return failContractCheck(res, start, "host.kv.get %s isolation breached: found=%v err=%v", pr.name, got != nil && got.Found, err)
		}
		del, err := h.del(pr.slug, extsdk.WireHostKVParams{RunToken: pr.token, ScopeKey: "tool-a", Key: "cursor"})
		if err != nil || del.Deleted {
			return failContractCheck(res, start, "host.kv.delete %s isolation breached: deleted=%v err=%v", pr.name, del != nil && del.Deleted, err)
		}
	}

	// Delete from owning scope succeeds.
	if delRes, err := h.del(pluginA, extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", ScopeKey: "tool-a", Key: "cursor"}); err != nil || !delRes.Deleted {
		return failContractCheck(res, start, "owner host.kv.delete failed: res=%+v err=%v", delRes, err)
	}

	// 3. Negative boundary & security vectors.
	overB64 := base64.StdEncoding.EncodeToString(buf)
	negatives := []struct {
		name string
		p    extsdk.WireHostKVParams
	}{
		{"missing run_token", extsdk.WireHostKVParams{Key: "k", ValueB64: "YQ=="}},
		{"invalid run_token", extsdk.WireHostKVParams{RunToken: "invalid", Key: "k", ValueB64: "YQ=="}},
		{"missing org_id claim", extsdk.WireHostKVParams{RunToken: "tok-no-org", Key: "k", ValueB64: "YQ=="}},
		{"empty scopes fail-closed", extsdk.WireHostKVParams{RunToken: "tok-empty-scopes", Key: "k", ValueB64: "YQ=="}},
		{"cross-space override", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", SpaceID: "space-2", Key: "k", ValueB64: "YQ=="}},
		{"exceeds 1 MiB ceiling", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", Key: "big", ValueB64: overB64}},
		{"invalid base64", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", Key: "k", ValueB64: "!!!not-base64!!!"}},
		{"negative ttl_sec", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", Key: "k", ValueB64: "YQ==", TTLSec: -1}},
		{"empty key", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", Key: "  ", ValueB64: "YQ=="}},
		{"nul byte in key", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", Key: "bad\x00key", ValueB64: "YQ=="}},
		{"overlong key", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", Key: strings.Repeat("k", wireV2MaxKVKeyLen+1), ValueB64: "YQ=="}},
		{"traversal scope_key", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", ScopeKey: "../escape", Key: "k", ValueB64: "YQ=="}},
		{"overlong scope_key", extsdk.WireHostKVParams{RunToken: "tok-org1-sp1-all", ScopeKey: strings.Repeat("s", wireV2MaxKVScopeKeyLen+1), Key: "k", ValueB64: "YQ=="}},
	}
	for _, tc := range negatives {
		if _, err := h.set(pluginA, tc.p); err == nil {
			return failContractCheck(res, start, "negative host.kv.set vector %q was not rejected", tc.name)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("1 MiB boundary + 3-axis (org/space/plugin) isolation verified; %d negative vectors rejected", len(negatives))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 6: host.file.upload_inline ---

func validateWireFileInlineVector(slug string, tokens map[string]wireV2TokenClaims, p extsdk.WireHostFileUploadInlineParams) (*extsdk.WireHostFileUploadResult, error) {
	_, spaceID, err := wireV2VerifyTokenScope(tokens, p.RunToken, p.SpaceID, "host:file")
	if err != nil {
		return nil, err
	}
	if err := extsdk.ValidateWireFilename(p.Filename); err != nil {
		return nil, err
	}
	if err := extsdk.ValidateWireMimeType(p.MimeType); err != nil {
		return nil, err
	}
	if base64.StdEncoding.DecodedLen(len(p.ContentB64)) > extsdk.WireMaxInlineFileBytes+3 {
		return nil, fmt.Errorf("inline file exceeds %d bytes hard cap", extsdk.WireMaxInlineFileBytes)
	}
	data, err := base64.StdEncoding.DecodeString(p.ContentB64)
	if err != nil {
		return nil, errors.New("content_b64 must be valid base64")
	}
	if len(data) > extsdk.WireMaxInlineFileBytes {
		return nil, fmt.Errorf("inline file %d bytes exceeds %d bytes hard cap", len(data), extsdk.WireMaxInlineFileBytes)
	}
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	if want := strings.ToLower(strings.TrimSpace(p.SHA256)); want != "" {
		if subtle.ConstantTimeCompare([]byte(digest), []byte(want)) != 1 {
			return nil, errors.New("sha256 mismatch")
		}
	}
	spaceSeg := spaceID
	if spaceSeg == "" {
		spaceSeg = "global"
	}
	uri := fmt.Sprintf("fdb://%s/ext:%s/blob/%s", spaceSeg, slug, digest)
	if _, err := extsdk.ParseURI(uri); err != nil {
		return nil, fmt.Errorf("generated blob URI invalid: %w", err)
	}
	return &extsdk.WireHostFileUploadResult{
		URI:       uri,
		Filename:  strings.TrimSpace(p.Filename),
		MimeType:  strings.ToLower(strings.TrimSpace(p.MimeType)),
		SizeBytes: int64(len(data)),
		SHA256:    digest,
		CreatedAt: time.Now().UTC(),
	}, nil
}

func runWireV2HostFileInlineCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.host_file_inline",
		Category: "wire_v2",
		Name:     "host.file.upload_inline 4 MiB Cap, Filename/MIME/SHA-256 & Scope Isolation",
		Required: true,
	}

	const slug = "ext-dify-runtime"
	tokens := wireV2StandardTokens()

	// Reuse a single 4 MiB + 1 byte buffer for both exact ceiling and overflow tests.
	buf := bytes.Repeat([]byte("F"), extsdk.WireMaxInlineFileBytes+1)
	exactSum := sha256.Sum256(buf[:extsdk.WireMaxInlineFileBytes])
	exactHex := hex.EncodeToString(exactSum[:])

	upRes, err := validateWireFileInlineVector(slug, tokens, extsdk.WireHostFileUploadInlineParams{
		RunToken:   "tok-org1-sp1-all",
		Filename:   "report.pdf",
		MimeType:   "application/pdf",
		ContentB64: base64.StdEncoding.EncodeToString(buf[:extsdk.WireMaxInlineFileBytes]),
		SHA256:     exactHex,
	})
	if err != nil || upRes.SizeBytes != extsdk.WireMaxInlineFileBytes || upRes.SHA256 != exactHex {
		return failContractCheck(res, start, "exact 4 MiB host.file.upload_inline failed: res=%+v err=%v", upRes, err)
	}

	smallB64 := base64.StdEncoding.EncodeToString([]byte("hello"))
	overB64 := base64.StdEncoding.EncodeToString(buf)
	negatives := []struct {
		name string
		p    extsdk.WireHostFileUploadInlineParams
	}{
		{"exceeds 4 MiB hard cap", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "big.bin", MimeType: "application/octet-stream", ContentB64: overB64}},
		{"traversal filename ..", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "../etc/passwd", MimeType: "text/plain", ContentB64: smallB64}},
		{"slash filename", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "dir/file.txt", MimeType: "text/plain", ContentB64: smallB64}},
		{"backslash filename", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: `dir\file.txt`, MimeType: "text/plain", ContentB64: smallB64}},
		{"dotdot filename", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "..", MimeType: "text/plain", ContentB64: smallB64}},
		{"control char filename", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "a\x00b.txt", MimeType: "text/plain", ContentB64: smallB64}},
		{"overlong filename", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: strings.Repeat("a", 256), MimeType: "text/plain", ContentB64: smallB64}},
		{"crlf mime injection", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "ok.txt", MimeType: "text/plain\r\nX-Evil: 1", ContentB64: smallB64}},
		{"mime with params", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "ok.txt", MimeType: "text/plain; charset=utf-8", ContentB64: smallB64}},
		{"mime missing subtype", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "ok.txt", MimeType: "application", ContentB64: smallB64}},
		{"invalid base64", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "ok.txt", MimeType: "text/plain", ContentB64: "***"}},
		{"sha256 mismatch", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", Filename: "ok.txt", MimeType: "text/plain", ContentB64: smallB64, SHA256: strings.Repeat("0", 64)}},
		{"missing host:file scope", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-kv-only", Filename: "ok.txt", MimeType: "text/plain", ContentB64: smallB64}},
		{"empty scopes fail-closed", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-empty-scopes", Filename: "ok.txt", MimeType: "text/plain", ContentB64: smallB64}},
		{"cross-space override", extsdk.WireHostFileUploadInlineParams{RunToken: "tok-org1-sp1-all", SpaceID: "space-2", Filename: "ok.txt", MimeType: "text/plain", ContentB64: smallB64}},
	}
	for _, tc := range negatives {
		if _, err := validateWireFileInlineVector(slug, tokens, tc.p); err == nil {
			return failContractCheck(res, start, "negative host.file.upload_inline vector %q was not rejected", tc.name)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("exact 4 MiB boundary & fdb:// URI verified; %d size/traversal/MIME/scope negative vectors rejected", len(negatives))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 7: host.file.presign_upload + host.file.commit ---

type conformancePendingUpload struct {
	PluginSlug     string
	OrgID          string
	SpaceID        string
	BlobKey        string
	Filename       string
	MimeType       string
	ExpectedSize   int64
	ExpectedSHA256 string
	ExpiresAt      time.Time
}

type conformanceUploadHarness struct {
	tokens  map[string]wireV2TokenClaims
	pending map[string]conformancePendingUpload
	blobs   map[string][]byte
	now     time.Time
	seq     int
}

func newConformanceUploadHarness(tokens map[string]wireV2TokenClaims, now time.Time) *conformanceUploadHarness {
	return &conformanceUploadHarness{
		tokens:  tokens,
		pending: make(map[string]conformancePendingUpload),
		blobs:   make(map[string][]byte),
		now:     now,
	}
}

func (u *conformanceUploadHarness) presign(slug string, p extsdk.WireHostFilePresignParams) (*extsdk.WireHostFilePresignResult, error) {
	claims, spaceID, err := wireV2VerifyTokenScope(u.tokens, p.RunToken, p.SpaceID, "host:file")
	if err != nil {
		return nil, err
	}
	if err := extsdk.ValidateWireFilename(p.Filename); err != nil {
		return nil, err
	}
	if err := extsdk.ValidateWireMimeType(p.MimeType); err != nil {
		return nil, err
	}
	if p.SizeBytes <= 0 || p.SizeBytes > wireV2MaxPresignFileBytes {
		return nil, fmt.Errorf("size_bytes %d out of range 1..%d", p.SizeBytes, wireV2MaxPresignFileBytes)
	}
	u.seq++
	uploadID := fmt.Sprintf("upl_conf_%02d", u.seq)
	blobKey := fmt.Sprintf("%s/staging-%s-%s", claims.OrgID, slug, uploadID)
	exp := u.now.Add(5 * time.Minute)
	u.pending[uploadID] = conformancePendingUpload{
		PluginSlug:     slug,
		OrgID:          claims.OrgID,
		SpaceID:        spaceID,
		BlobKey:        blobKey,
		Filename:       strings.TrimSpace(p.Filename),
		MimeType:       strings.ToLower(strings.TrimSpace(p.MimeType)),
		ExpectedSize:   p.SizeBytes,
		ExpectedSHA256: strings.ToLower(strings.TrimSpace(p.SHA256)),
		ExpiresAt:      exp,
	}
	return &extsdk.WireHostFilePresignResult{
		UploadID:  uploadID,
		UploadURL: "https://storage.example/upload/" + blobKey,
		Method:    "PUT",
		Headers:   map[string]string{"Content-Type": strings.ToLower(strings.TrimSpace(p.MimeType))},
		BlobKey:   blobKey,
		ExpiresAt: exp,
	}, nil
}

func (u *conformanceUploadHarness) commit(slug string, p extsdk.WireHostFileCommitParams) (*extsdk.WireHostFileUploadResult, error) {
	claims, spaceID, err := wireV2VerifyTokenScope(u.tokens, p.RunToken, "", "host:file")
	if err != nil {
		return nil, err
	}
	entry, ok := u.pending[strings.TrimSpace(p.UploadID)]
	if !ok {
		return nil, errors.New("unknown or already committed upload_id")
	}
	if !entry.ExpiresAt.After(u.now) {
		delete(u.pending, p.UploadID)
		return nil, errors.New("presigned upload expired")
	}
	if entry.PluginSlug != slug || entry.OrgID != claims.OrgID || entry.SpaceID != spaceID {
		return nil, errors.New("upload_id does not belong to caller scope")
	}
	delete(u.pending, p.UploadID)

	data, ok := u.blobs[entry.BlobKey]
	if !ok {
		return nil, errors.New("uploaded blob not found")
	}
	if int64(len(data)) != entry.ExpectedSize || (p.SizeBytes > 0 && int64(len(data)) != p.SizeBytes) {
		return nil, errors.New("blob size mismatch")
	}
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	wantSHA := strings.ToLower(strings.TrimSpace(p.SHA256))
	if wantSHA == "" {
		wantSHA = entry.ExpectedSHA256
	}
	if wantSHA != "" && subtle.ConstantTimeCompare([]byte(digest), []byte(wantSHA)) != 1 {
		return nil, errors.New("committed blob sha256 mismatch")
	}
	uri := fmt.Sprintf("fdb://%s/ext:%s/blob/%s", entry.SpaceID, slug, digest)
	if _, err := extsdk.ParseURI(uri); err != nil {
		return nil, err
	}
	return &extsdk.WireHostFileUploadResult{
		URI:       uri,
		BlobKey:   entry.BlobKey,
		Filename:  entry.Filename,
		MimeType:  entry.MimeType,
		SizeBytes: int64(len(data)),
		SHA256:    digest,
		CreatedAt: u.now,
	}, nil
}

func runWireV2HostFileTwoPhaseCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.host_file_twophase",
		Category: "wire_v2",
		Name:     "host.file.{presign_upload,commit} Two-Phase Security, Replay & Tenant Isolation",
		Required: true,
	}

	const pluginA = "ext-dify-runtime"
	const pluginB = "ext-other"
	now := time.Now().UTC().Truncate(time.Second)
	u := newConformanceUploadHarness(wireV2StandardTokens(), now)

	// Presign negative vectors: size bounds, filename/mime, scope, cross-space.
	badPresigns := []struct {
		name string
		p    extsdk.WireHostFilePresignParams
	}{
		{"zero size_bytes", extsdk.WireHostFilePresignParams{RunToken: "tok-org1-sp1-all", Filename: "a.bin", MimeType: "application/octet-stream", SizeBytes: 0}},
		{"exceeds 100 MiB cap", extsdk.WireHostFilePresignParams{RunToken: "tok-org1-sp1-all", Filename: "a.bin", MimeType: "application/octet-stream", SizeBytes: wireV2MaxPresignFileBytes + 1}},
		{"traversal filename", extsdk.WireHostFilePresignParams{RunToken: "tok-org1-sp1-all", Filename: "../a.bin", MimeType: "application/octet-stream", SizeBytes: 1024}},
		{"missing host:file scope", extsdk.WireHostFilePresignParams{RunToken: "tok-kv-only", Filename: "a.bin", MimeType: "application/octet-stream", SizeBytes: 1024}},
		{"cross-space presign", extsdk.WireHostFilePresignParams{RunToken: "tok-org1-sp1-all", SpaceID: "space-2", Filename: "a.bin", MimeType: "application/octet-stream", SizeBytes: 1024}},
	}
	for _, tc := range badPresigns {
		if _, err := u.presign(pluginA, tc.p); err == nil {
			return failContractCheck(res, start, "negative presign_upload vector %q was not rejected", tc.name)
		}
	}

	// Happy two-phase flow + hijack / replay defenses.
	payload := bytes.Repeat([]byte("P"), 8192)
	sum := sha256.Sum256(payload)
	hexSum := hex.EncodeToString(sum[:])

	pre, err := u.presign(pluginA, extsdk.WireHostFilePresignParams{
		RunToken:  "tok-org1-sp1-all",
		Filename:  "video.mp4",
		MimeType:  "video/mp4",
		SizeBytes: int64(len(payload)),
		SHA256:    hexSum,
	})
	if err != nil || pre.Method != "PUT" || pre.UploadID == "" || pre.UploadURL == "" {
		return failContractCheck(res, start, "valid presign_upload failed: res=%+v err=%v", pre, err)
	}
	u.blobs[pre.BlobKey] = payload

	// Cross-plugin, cross-org, cross-space commit hijacks MUST fail without consuming upload_id.
	if _, err := u.commit(pluginB, extsdk.WireHostFileCommitParams{RunToken: "tok-org1-sp1-all", UploadID: pre.UploadID}); err == nil {
		return failContractCheck(res, start, "cross-plugin host.file.commit hijack was not rejected")
	}
	if _, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{RunToken: "tok-org2-sp1-all", UploadID: pre.UploadID}); err == nil {
		return failContractCheck(res, start, "cross-org host.file.commit hijack was not rejected")
	}
	if _, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{RunToken: "tok-org1-sp2-all", UploadID: pre.UploadID}); err == nil {
		return failContractCheck(res, start, "cross-space host.file.commit hijack was not rejected")
	}
	if _, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{RunToken: "tok-org1-no-space", UploadID: pre.UploadID}); err == nil {
		return failContractCheck(res, start, "empty-space org token host.file.commit hijack was not rejected")
	}

	// Owner commit succeeds.
	committed, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{
		RunToken:  "tok-org1-sp1-all",
		UploadID:  pre.UploadID,
		SHA256:    hexSum,
		SizeBytes: int64(len(payload)),
	})
	if err != nil || committed.SHA256 != hexSum || committed.SizeBytes != int64(len(payload)) {
		return failContractCheck(res, start, "owner host.file.commit failed: res=%+v err=%v", committed, err)
	}

	// Replay commit MUST fail.
	if _, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{RunToken: "tok-org1-sp1-all", UploadID: pre.UploadID}); err == nil {
		return failContractCheck(res, start, "replay host.file.commit was not rejected")
	}

	// Digest mismatch & expiry negative vectors.
	preBadSHA, err := u.presign(pluginA, extsdk.WireHostFilePresignParams{
		RunToken:  "tok-org1-sp1-all",
		Filename:  "tampered.bin",
		MimeType:  "application/octet-stream",
		SizeBytes: int64(len(payload)),
		SHA256:    strings.Repeat("f", 64),
	})
	if err != nil {
		return failContractCheck(res, start, "presign for digest-mismatch vector failed: %v", err)
	}
	u.blobs[preBadSHA.BlobKey] = payload
	if _, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{RunToken: "tok-org1-sp1-all", UploadID: preBadSHA.UploadID}); err == nil {
		return failContractCheck(res, start, "host.file.commit sha256 mismatch was not rejected")
	}

	preExpired, err := u.presign(pluginA, extsdk.WireHostFilePresignParams{
		RunToken:  "tok-org1-sp1-all",
		Filename:  "late.bin",
		MimeType:  "application/octet-stream",
		SizeBytes: int64(len(payload)),
	})
	if err != nil {
		return failContractCheck(res, start, "presign for expiry vector failed: %v", err)
	}
	u.blobs[preExpired.BlobKey] = payload
	u.now = u.now.Add(10 * time.Minute)
	if _, err := u.commit(pluginA, extsdk.WireHostFileCommitParams{RunToken: "tok-org1-sp1-all", UploadID: preExpired.UploadID}); err == nil {
		return failContractCheck(res, start, "expired host.file.commit was not rejected")
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("presign_upload -> commit flow verified; %d presign + 6 hijack/replay/digest/expiry negative vectors rejected", len(badPresigns))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 8: host.llm.invoke ---

func wireV2PluginHasLLMPermission(declaredScopes []string) bool {
	for _, s := range declaredScopes {
		switch strings.ToLower(strings.TrimSpace(s)) {
		case "model:llm", "host:llm", "llm:invoke", "permission.model.llm", extsdk.WireMethodHostLLMInvoke, "host:*", "*":
			return true
		}
	}
	return false
}

func validateWireHostLLMVector(declaredScopes []string, tokens map[string]wireV2TokenClaims, p extsdk.WireHostLLMInvokeParams) error {
	if !wireV2PluginHasLLMPermission(declaredScopes) {
		return errors.New("plugin lacks model:llm / permission.model.llm declaration")
	}
	claims, _, err := wireV2VerifyTokenScope(tokens, p.RunToken, "", "host:llm")
	if err != nil {
		return err
	}
	if p.Depth < 0 {
		return errors.New("depth must be >= 0")
	}
	effDepth := p.Depth
	if claims.Depth > effDepth {
		effDepth = claims.Depth
	}
	effDepth++
	if effDepth > extsdk.WireMaxEventDepth {
		return fmt.Errorf("host.llm.invoke depth %d exceeds max_depth %d", effDepth, extsdk.WireMaxEventDepth)
	}
	if len(p.Messages) == 0 {
		return errors.New("messages must not be empty")
	}
	for i, m := range p.Messages {
		switch strings.ToLower(strings.TrimSpace(m.Role)) {
		case "system", "user", "assistant", "tool":
		default:
			return fmt.Errorf("messages[%d] invalid role %q", i, m.Role)
		}
	}
	if p.MaxTokens < 0 || p.MaxTokens > wireV2MaxLLMMaxTokensCap {
		return fmt.Errorf("max_tokens must be between 0 and %d", wireV2MaxLLMMaxTokensCap)
	}
	return nil
}

func runWireV2HostLLMInvokeCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.host_llm_invoke",
		Category: "wire_v2",
		Name:     "host.llm.invoke Permission Gate, Depth Cap & Payload Validation",
		Required: true,
	}

	tokens := wireV2StandardTokens()
	temp := 0.2
	validReq := extsdk.WireHostLLMInvokeParams{
		RunToken:       "tok-org1-sp1-all",
		ModelHint:      "fast",
		Messages:       []extsdk.WireHostLLMMessage{{Role: "system", Content: "Be concise."}, {Role: "user", Content: "Summarize"}},
		ResponseSchema: map[string]any{"type": "object"},
		JSONMode:       true,
		MaxTokens:      512,
		Temperature:    &temp,
		Depth:          extsdk.WireMaxEventDepth - 1, // +1 == WireMaxEventDepth (exact allowed boundary)
	}
	if err := validateWireHostLLMVector([]string{"model:llm"}, tokens, validReq); err != nil {
		return failContractCheck(res, start, "valid host.llm.invoke rejected: %v", err)
	}
	if err := validateWireHostLLMVector([]string{"permission.model.llm"}, tokens, validReq); err != nil {
		return failContractCheck(res, start, "valid permission.model.llm alias rejected: %v", err)
	}
	llmRaw, _ := json.Marshal(extsdk.WireHostLLMInvokeResult{
		Content:      `{"summary":"ok"}`,
		FinishReason: "stop",
		Usage:        extsdk.WireHostLLMUsage{PromptTokens: 12, CompletionTokens: 6, TotalTokens: 18, Model: "fast"},
	})
	var llmOut extsdk.WireHostLLMInvokeResult
	if err := json.Unmarshal(llmRaw, &llmOut); err != nil || llmOut.Usage.TotalTokens != 18 {
		return failContractCheck(res, start, "WireHostLLMInvokeResult round-trip failed")
	}

	negatives := []struct {
		name   string
		scopes []string
		p      extsdk.WireHostLLMInvokeParams
	}{
		{"missing manifest model:llm permission", nil, validReq},
		{"missing host:llm token scope", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-kv-only", Messages: validReq.Messages}},
		{"empty scopes fail-closed", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-empty-scopes", Messages: validReq.Messages}},
		{"depth exceeds max_depth", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-org1-sp1-all", Messages: validReq.Messages, Depth: extsdk.WireMaxEventDepth}},
		{"token depth exceeds max_depth", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-deep", Messages: validReq.Messages}},
		{"negative depth", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-org1-sp1-all", Messages: validReq.Messages, Depth: -1}},
		{"empty messages", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-org1-sp1-all"}},
		{"invalid message role", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-org1-sp1-all", Messages: []extsdk.WireHostLLMMessage{{Role: "root", Content: "pwn"}}}},
		{"negative max_tokens", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-org1-sp1-all", Messages: validReq.Messages, MaxTokens: -1}},
		{"max_tokens exceeds cap", []string{"model:llm"}, extsdk.WireHostLLMInvokeParams{RunToken: "tok-org1-sp1-all", Messages: validReq.Messages, MaxTokens: wireV2MaxLLMMaxTokensCap + 1}},
	}
	for _, tc := range negatives {
		if err := validateWireHostLLMVector(tc.scopes, tokens, tc.p); err == nil {
			return failContractCheck(res, start, "negative host.llm.invoke vector %q was not rejected", tc.name)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("host.llm.invoke permission/depth/schema contract verified; %d negative vectors rejected", len(negatives))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// --- Check 9: host.credential.refresh ---

func validateWireCredentialRefreshRequest(tokens map[string]wireV2TokenClaims, credOwners map[string]string, p extsdk.WireHostCredentialRefreshParams) (wireV2TokenClaims, string, error) {
	claims, _, err := wireV2VerifyTokenScope(tokens, p.RunToken, "", "host:credential")
	if err != nil {
		return wireV2TokenClaims{}, "", err
	}
	credRef := strings.TrimSpace(p.CredentialID)
	if credRef == "" {
		credRef = strings.TrimSpace(p.CredentialSlot)
	}
	if credRef == "" {
		return wireV2TokenClaims{}, "", errors.New("credential_id or credential_slot is required")
	}
	if ownerOrg, ok := credOwners[credRef]; ok && ownerOrg != claims.OrgID {
		return wireV2TokenClaims{}, "", errors.New("credential does not belong to caller org")
	}
	return claims, credRef, nil
}

func validateWireCredentialRefreshResponse(raw []byte, now time.Time) error {
	lower := strings.ToLower(string(raw))
	for _, forbidden := range []string{"client_secret", "refresh_token", "private_key"} {
		if strings.Contains(lower, forbidden) {
			return fmt.Errorf("credential refresh response leaked forbidden secret field %q", forbidden)
		}
	}
	var out extsdk.WireHostCredentialRefreshResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return fmt.Errorf("decode credential refresh result: %w", err)
	}
	if strings.TrimSpace(out.AccessToken) == "" {
		return errors.New("access_token must not be empty")
	}
	if !out.ExpiresAt.After(now) {
		return errors.New("expires_at must be in the future for short-lived access_token")
	}
	return nil
}

type conformanceSingleflight struct {
	mu    sync.Mutex
	calls map[string]*conformanceSFCall
}

type conformanceSFCall struct {
	wg  sync.WaitGroup
	val any
	err error
}

func (g *conformanceSingleflight) do(key string, fn func() (any, error)) (any, error) {
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*conformanceSFCall)
	}
	if c, ok := g.calls[key]; ok {
		g.mu.Unlock()
		c.wg.Wait()
		return c.val, c.err
	}
	c := &conformanceSFCall{}
	c.wg.Add(1)
	g.calls[key] = c
	g.mu.Unlock()

	c.val, c.err = fn()
	c.wg.Done()

	g.mu.Lock()
	delete(g.calls, key)
	g.mu.Unlock()
	return c.val, c.err
}

func runWireV2HostCredentialRefreshCheck() CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "wire_v2.host_credential_refresh",
		Category: "wire_v2",
		Name:     "host.credential.refresh Secret Redaction, Tenant Isolation & Singleflight",
		Required: true,
	}

	now := time.Now().UTC().Truncate(time.Second)
	tokens := wireV2StandardTokens()
	owners := map[string]string{
		"cred-org1-oauth": "org-1",
		"slot-slack":      "org-1",
		"cred-org2-oauth": "org-2",
	}

	// Positive request vectors (by credential_id and credential_slot).
	for _, p := range []extsdk.WireHostCredentialRefreshParams{
		{RunToken: "tok-org1-sp1-all", CredentialID: "cred-org1-oauth", ForceRefresh: true},
		{RunToken: "tok-org1-sp1-all", CredentialSlot: "slot-slack"},
	} {
		if _, _, err := validateWireCredentialRefreshRequest(tokens, owners, p); err != nil {
			return failContractCheck(res, start, "valid host.credential.refresh rejected: %v", err)
		}
	}

	// Verify response hygiene & tenant-keyed singleflight coalescing (8 concurrent calls -> 1 refresh per org).
	var sf conformanceSingleflight
	var hits atomic.Int32
	gate := make(chan struct{})
	var wg sync.WaitGroup
	errCh := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			claims, ref, err := validateWireCredentialRefreshRequest(tokens, owners, extsdk.WireHostCredentialRefreshParams{
				RunToken:     "tok-org1-sp1-all",
				CredentialID: "cred-org1-oauth",
				ForceRefresh: true,
			})
			if err != nil {
				errCh <- err
				return
			}
			val, err := sf.do(claims.OrgID+":"+ref, func() (any, error) {
				hits.Add(1)
				<-gate
				return json.Marshal(extsdk.WireHostCredentialRefreshResult{
					CredentialID: ref,
					AccessToken:  "ya29.short_lived_conformance",
					TokenType:    "Bearer",
					ExpiresAt:    now.Add(15 * time.Minute),
					Scope:        "chat:write",
				})
			})
			if err != nil {
				errCh <- err
				return
			}
			if err := validateWireCredentialRefreshResponse(val.([]byte), now); err != nil {
				errCh <- err
			}
		}()
	}
	time.Sleep(15 * time.Millisecond)
	close(gate)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		return failContractCheck(res, start, "concurrent credential refresh failed: %v", err)
	}
	if gotHits := hits.Load(); gotHits != 1 {
		return failContractCheck(res, start, "singleflight storm protection failed: expected 1 refresh, got %d", gotHits)
	}

	// Negative request vectors.
	badReqs := []struct {
		name string
		p    extsdk.WireHostCredentialRefreshParams
	}{
		{"missing run_token", extsdk.WireHostCredentialRefreshParams{CredentialID: "cred-org1-oauth"}},
		{"missing host:credential scope", extsdk.WireHostCredentialRefreshParams{RunToken: "tok-kv-only", CredentialID: "cred-org1-oauth"}},
		{"empty scopes fail-closed", extsdk.WireHostCredentialRefreshParams{RunToken: "tok-empty-scopes", CredentialID: "cred-org1-oauth"}},
		{"missing credential_id and slot", extsdk.WireHostCredentialRefreshParams{RunToken: "tok-org1-sp1-all"}},
		{"cross-org credential access", extsdk.WireHostCredentialRefreshParams{RunToken: "tok-org2-sp1-all", CredentialID: "cred-org1-oauth"}},
	}
	for _, tc := range badReqs {
		if _, _, err := validateWireCredentialRefreshRequest(tokens, owners, tc.p); err == nil {
			return failContractCheck(res, start, "negative host.credential.refresh request %q was not rejected", tc.name)
		}
	}

	// Negative response hygiene vectors (must detect leaked long-lived secrets or expired/empty token).
	badResps := []struct {
		name string
		raw  string
	}{
		{"leaked client_secret", fmt.Sprintf(`{"access_token":"ok","client_secret":"s3cr3t","expires_at":%q}`, now.Add(time.Minute).Format(time.RFC3339))},
		{"leaked refresh_token", fmt.Sprintf(`{"access_token":"ok","refresh_token":"rt_123","expires_at":%q}`, now.Add(time.Minute).Format(time.RFC3339))},
		{"empty access_token", fmt.Sprintf(`{"access_token":"","expires_at":%q}`, now.Add(time.Minute).Format(time.RFC3339))},
		{"expired token", fmt.Sprintf(`{"access_token":"ok","expires_at":%q}`, now.Add(-time.Minute).Format(time.RFC3339))},
	}
	for _, tc := range badResps {
		if err := validateWireCredentialRefreshResponse([]byte(tc.raw), now); err == nil {
			return failContractCheck(res, start, "negative host.credential.refresh response %q was not rejected", tc.name)
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("singleflight coalescing (8->1), short-lived access_token contract & %d negative request/redaction vectors verified", len(badReqs)+len(badResps))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}
