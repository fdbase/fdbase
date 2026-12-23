package ha

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// HeaderClusterSig carries the hex-encoded HMAC-SHA256 signature authenticating internal cluster requests.
	HeaderClusterSig = "X-FDBase-Cluster-Sig"
	// HeaderClusterNode identifies the originating cluster node on internal requests.
	HeaderClusterNode = "X-FDBase-Cluster-Node"
	// HeaderClusterTimestamp carries the Unix timestamp (seconds) covered by HeaderClusterSig.
	HeaderClusterTimestamp = "X-FDBase-Cluster-Timestamp"
	// HeaderClusterNonce carries a unique per-request random nonce to block replays inside the skew window.
	HeaderClusterNonce = "X-FDBase-Cluster-Nonce"
	// HeaderClusterBodySHA256 carries the hex-encoded SHA-256 digest of the raw request body.
	HeaderClusterBodySHA256 = "X-FDBase-Cluster-Body-SHA256"

	// DefaultSignatureMaxSkew bounds acceptable clock skew / replay window for cluster HMAC auth.
	DefaultSignatureMaxSkew = 5 * time.Minute

	// MaxSignedBodyBytes caps the request body size buffered for cluster HMAC body signing/verification.
	MaxSignedBodyBytes = 16 << 20

	emptyBodySHA256Hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	maxReplayEntries   = 65536
)

// PeerInfo describes a node known to the cluster peer registry (safe for sanitized admin APIs).
type PeerInfo struct {
	NodeID     string    `json:"node_id"`
	PeerURL    string    `json:"peer_url,omitempty"`
	Version    string    `json:"version,omitempty"`
	DeployMode string    `json:"deploy_mode,omitempty"`
	Status     string    `json:"status"`
	Self       bool      `json:"self"`
	LastSeen   time.Time `json:"last_seen"`
}

// PeerRegistry tracks this node's identity and reachable internal peer URLs for cross-node
// SSE reverse proxying and internal cluster signaling.
type PeerRegistry struct {
	mu      sync.RWMutex
	selfID  string
	selfURL string
	peers   map[string]PeerInfo
}

// NewPeerRegistry creates a PeerRegistry seeded with self and optional static peers.
func NewPeerRegistry(selfID, selfURL string, staticPeers map[string]string) *PeerRegistry {
	selfID = strings.TrimSpace(selfID)
	if selfID == "" {
		selfID = "fdbase-node-local"
	}
	selfURL = normalizePeerURL(selfURL)
	now := time.Now().UTC()

	r := &PeerRegistry{
		selfID:  selfID,
		selfURL: selfURL,
		peers:   make(map[string]PeerInfo),
	}
	r.peers[selfID] = PeerInfo{
		NodeID:   selfID,
		PeerURL:  selfURL,
		Status:   "online",
		Self:     true,
		LastSeen: now,
	}
	for id, rawURL := range staticPeers {
		id = strings.TrimSpace(id)
		normURL := normalizePeerURL(rawURL)
		if id == "" || normURL == "" {
			continue
		}
		if id == selfID {
			info := r.peers[selfID]
			if info.PeerURL == "" {
				info.PeerURL = normURL
				r.selfURL = normURL
				r.peers[selfID] = info
			}
			continue
		}
		r.peers[id] = PeerInfo{
			NodeID:   id,
			PeerURL:  normURL,
			Status:   "online",
			Self:     false,
			LastSeen: now,
		}
	}
	return r
}

// ParsePeers parses a comma-separated FDBASE_CLUSTER_PEERS string of the form
// "node-a=http://10.0.0.1:8080,node-b=http://10.0.0.2:8080" into a node_id -> baseURL map.
func ParsePeers(raw string) map[string]string {
	out := make(map[string]string)
	for _, entry := range strings.Split(raw, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 || idx >= len(entry)-1 {
			continue
		}
		nodeID := strings.TrimSpace(entry[:idx])
		peerURL := normalizePeerURL(entry[idx+1:])
		if nodeID != "" && peerURL != "" {
			out[nodeID] = peerURL
		}
	}
	return out
}

// SelfID returns the local node identifier.
func (r *PeerRegistry) SelfID() string {
	if r == nil {
		return ""
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.selfID
}

// SelfURL returns the local node's advertised internal peer URL.
func (r *PeerRegistry) SelfURL() string {
	if r == nil {
		return ""
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.selfURL
}

// SetSelfMeta updates the local node's advertised Version and DeployMode for HA rollout visibility.
func (r *PeerRegistry) SetSelfMeta(version, deployMode string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	info := r.peers[r.selfID]
	info.NodeID = r.selfID
	info.Self = true
	if info.Status == "" {
		info.Status = "online"
	}
	if v := strings.TrimSpace(version); v != "" {
		info.Version = v
	}
	if dm := strings.TrimSpace(deployMode); dm != "" {
		info.DeployMode = dm
	}
	info.LastSeen = time.Now().UTC()
	r.peers[r.selfID] = info
}

// UpsertPeer registers or refreshes a peer's internal URL and marks it online.
func (r *PeerRegistry) UpsertPeer(nodeID, peerURL string) {
	r.UpsertPeerMeta(nodeID, peerURL, "", "")
}

// UpsertPeerMeta registers or refreshes a peer's internal URL, version, and deploy mode.
func (r *PeerRegistry) UpsertPeerMeta(nodeID, peerURL, version, deployMode string) {
	if r == nil {
		return
	}
	nodeID = strings.TrimSpace(nodeID)
	normURL := normalizePeerURL(peerURL)
	if nodeID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	isSelf := nodeID == r.selfID
	if isSelf && normURL != "" {
		r.selfURL = normURL
	}
	prev := r.peers[nodeID]
	effVersion := strings.TrimSpace(version)
	if effVersion == "" {
		effVersion = prev.Version
	}
	effDeployMode := strings.TrimSpace(deployMode)
	if effDeployMode == "" {
		effDeployMode = prev.DeployMode
	}
	r.peers[nodeID] = PeerInfo{
		NodeID:     nodeID,
		PeerURL:    normURL,
		Version:    effVersion,
		DeployMode: effDeployMode,
		Status:     "online",
		Self:       isSelf,
		LastSeen:   time.Now().UTC(),
	}
}

// RemovePeer removes a non-self peer from the registry.
func (r *PeerRegistry) RemovePeer(nodeID string) {
	if r == nil {
		return
	}
	nodeID = strings.TrimSpace(nodeID)
	r.mu.Lock()
	defer r.mu.Unlock()
	if nodeID == r.selfID {
		return
	}
	delete(r.peers, nodeID)
}

// ResolvePeerURL returns the internal HTTP base URL for a remote peer nodeID.
func (r *PeerRegistry) ResolvePeerURL(nodeID string) (string, bool) {
	if r == nil {
		return "", false
	}
	nodeID = strings.TrimSpace(nodeID)
	if nodeID == "" {
		return "", false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	info, ok := r.peers[nodeID]
	if !ok || info.PeerURL == "" {
		return "", false
	}
	return info.PeerURL, true
}

// Snapshot returns a deterministic, sorted snapshot of all known nodes.
func (r *PeerRegistry) Snapshot() []PeerInfo {
	if r == nil {
		return []PeerInfo{}
	}
	r.mu.RLock()
	items := make([]PeerInfo, 0, len(r.peers))
	for _, info := range r.peers {
		items = append(items, info)
	}
	r.mu.RUnlock()

	sort.Slice(items, func(i, j int) bool {
		if items[i].Self != items[j].Self {
			return items[i].Self
		}
		return items[i].NodeID < items[j].NodeID
	})
	return items
}

type clusterReplayCache struct {
	mu      sync.Mutex
	entries map[string]time.Time
}

var defaultReplayCache = &clusterReplayCache{
	entries: make(map[string]time.Time),
}

func (c *clusterReplayCache) checkAndRecord(key string, now time.Time, ttl time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]time.Time)
	}
	if exp, exists := c.entries[key]; exists && !now.After(exp) {
		return false
	}
	if len(c.entries) >= 1024 {
		for k, exp := range c.entries {
			if now.After(exp) {
				delete(c.entries, k)
			}
		}
	}
	if len(c.entries) >= maxReplayEntries {
		return false
	}
	c.entries[key] = now.Add(ttl)
	return true
}

func readAndRestoreBody(req *http.Request) ([]byte, bool) {
	if req == nil || req.Body == nil || req.Body == http.NoBody {
		return nil, true
	}
	raw, err := io.ReadAll(io.LimitReader(req.Body, MaxSignedBodyBytes+1))
	_ = req.Body.Close()
	if err != nil || len(raw) > MaxSignedBodyBytes {
		return nil, false
	}
	req.Body = io.NopCloser(bytes.NewReader(raw))
	req.ContentLength = int64(len(raw))
	req.GetBody = func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(raw)), nil
	}
	return raw, true
}

func sha256Hex(raw []byte) string {
	if len(raw) == 0 {
		return emptyBodySHA256Hex
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// SignRequest attaches HMAC-SHA256 inter-node authentication headers to req,
// binding method, path, query, node ID, timestamp, random replay nonce, and SHA-256(body).
func SignRequest(req *http.Request, nodeID, secret string, now time.Time) {
	if req == nil {
		return
	}
	nodeID = strings.TrimSpace(nodeID)
	if nodeID != "" {
		req.Header.Set(HeaderClusterNode, nodeID)
	}
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return
	}
	rawBody, ok := readAndRestoreBody(req)
	if !ok {
		return
	}
	var nonceBuf [16]byte
	if _, err := rand.Read(nonceBuf[:]); err != nil {
		return
	}
	nonce := hex.EncodeToString(nonceBuf[:])
	bodyHash := sha256Hex(rawBody)

	if now.IsZero() {
		now = time.Now().UTC()
	}
	ts := strconv.FormatInt(now.UTC().Unix(), 10)
	req.Header.Set(HeaderClusterTimestamp, ts)
	req.Header.Set(HeaderClusterNonce, nonce)
	req.Header.Set(HeaderClusterBodySHA256, bodyHash)
	sig := computeRequestHMAC(req.Method, req.URL.Path, req.URL.RawQuery, nodeID, ts, nonce, bodyHash, secret)
	req.Header.Set(HeaderClusterSig, sig)
}

// VerifyRequest validates the HMAC-SHA256 inter-node authentication headers on req,
// verifying SHA-256(body), timestamp skew, HMAC signature, and single-use replay nonce.
// Restores req.Body on success so downstream handlers can read the verified payload.
// Returns the authenticated source node_id and true on success.
func VerifyRequest(req *http.Request, secret string, now time.Time, maxSkew time.Duration) (string, bool) {
	if req == nil {
		return "", false
	}
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return "", false
	}
	nodeID := strings.TrimSpace(req.Header.Get(HeaderClusterNode))
	tsRaw := strings.TrimSpace(req.Header.Get(HeaderClusterTimestamp))
	nonce := strings.TrimSpace(req.Header.Get(HeaderClusterNonce))
	gotBodyHash := strings.ToLower(strings.TrimSpace(req.Header.Get(HeaderClusterBodySHA256)))
	gotSig := strings.TrimSpace(req.Header.Get(HeaderClusterSig))
	if nodeID == "" || tsRaw == "" || len(nonce) < 16 || len(nonce) > 128 || len(gotBodyHash) != 64 || gotSig == "" {
		return "", false
	}

	tsUnix, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return "", false
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if maxSkew <= 0 {
		maxSkew = DefaultSignatureMaxSkew
	}
	nowUTC := now.UTC()
	tsTime := time.Unix(tsUnix, 0).UTC()
	delta := nowUTC.Sub(tsTime)
	if delta < 0 {
		delta = -delta
	}
	if delta > maxSkew {
		return "", false
	}

	rawBody, ok := readAndRestoreBody(req)
	if !ok {
		return "", false
	}
	actualBodyHash := sha256Hex(rawBody)
	if subtle.ConstantTimeCompare([]byte(gotBodyHash), []byte(actualBodyHash)) != 1 {
		return "", false
	}

	expected := computeRequestHMAC(req.Method, req.URL.Path, req.URL.RawQuery, nodeID, tsRaw, nonce, actualBodyHash, secret)
	if !hmac.Equal([]byte(gotSig), []byte(expected)) {
		return "", false
	}

	// Retain nonce until ts + maxSkew + 1s (at least maxSkew) so future-skewed timestamps
	// cannot be replayed after now + maxSkew while still within |now' - ts| <= maxSkew.
	replayTTL := tsTime.Add(maxSkew).Sub(nowUTC) + time.Second
	if replayTTL < maxSkew {
		replayTTL = maxSkew
	}
	replayKey := nodeID + "\x00" + tsRaw + "\x00" + nonce
	if !defaultReplayCache.checkAndRecord(replayKey, nowUTC, replayTTL) {
		return "", false
	}
	return nodeID, true
}

func computeRequestHMAC(method, path, rawQuery, nodeID, ts, nonce, bodyHash, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strings.ToUpper(strings.TrimSpace(method))))
	mac.Write([]byte("\n"))
	mac.Write([]byte(path))
	mac.Write([]byte("\n"))
	mac.Write([]byte(rawQuery))
	mac.Write([]byte("\n"))
	mac.Write([]byte(nodeID))
	mac.Write([]byte("\n"))
	mac.Write([]byte(ts))
	mac.Write([]byte("\n"))
	mac.Write([]byte(nonce))
	mac.Write([]byte("\n"))
	mac.Write([]byte(bodyHash))
	return hex.EncodeToString(mac.Sum(nil))
}

func normalizePeerURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return strings.TrimRight(u.String(), "/")
}
