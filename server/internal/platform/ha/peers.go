package ha

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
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
	mu          sync.RWMutex
	selfID      string
	selfURL     string
	peers       map[string]PeerInfo
	staticPeers map[string]bool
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
		selfID:      selfID,
		selfURL:     selfURL,
		peers:       make(map[string]PeerInfo),
		staticPeers: make(map[string]bool),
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
		r.staticPeers[id] = true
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

type replayExpiryItem struct {
	key string
	exp time.Time
}

type clusterReplayCache struct {
	mu      sync.Mutex
	entries map[string]time.Time
	heap    []replayExpiryItem
}

var (
	defaultReplayCache = &clusterReplayCache{
		entries: make(map[string]time.Time),
	}
	emptyBodySHA256Bytes = sha256.Sum256(nil)
	haScratchPool        = sync.Pool{
		New: func() any {
			b := make([]byte, 0, 512)
			return &b
		},
	}
)

func (c *clusterReplayCache) pushMin(item replayExpiryItem) {
	c.heap = append(c.heap, item)
	i := len(c.heap) - 1
	for i > 0 {
		parent := (i - 1) / 2
		if !c.heap[i].exp.Before(c.heap[parent].exp) {
			break
		}
		c.heap[i], c.heap[parent] = c.heap[parent], c.heap[i]
		i = parent
	}
}

func (c *clusterReplayCache) popMin() replayExpiryItem {
	last := len(c.heap) - 1
	minItem := c.heap[0]
	if last > 0 {
		c.heap[0] = c.heap[last]
	}
	c.heap[last] = replayExpiryItem{}
	c.heap = c.heap[:last]
	n := len(c.heap)
	i := 0
	for {
		left := 2*i + 1
		if left >= n {
			break
		}
		smallest := left
		if right := left + 1; right < n && c.heap[right].exp.Before(c.heap[left].exp) {
			smallest = right
		}
		if !c.heap[smallest].exp.Before(c.heap[i].exp) {
			break
		}
		c.heap[i], c.heap[smallest] = c.heap[smallest], c.heap[i]
		i = smallest
	}
	return minItem
}

func (c *clusterReplayCache) checkAndRecord(key string, now time.Time, ttl time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]time.Time)
	}
	// Evict only genuinely expired entries from the expiry min-heap (O(1) when none expired).
	for len(c.heap) > 0 && now.After(c.heap[0].exp) {
		item := c.popMin()
		if curExp, ok := c.entries[item.key]; ok && curExp.Equal(item.exp) {
			delete(c.entries, item.key)
		}
	}
	// Fallback sweep ONLY if entries were injected directly into the map bypassing checkAndRecord.
	if len(c.entries) >= 1024 && len(c.entries) > len(c.heap) {
		for k, exp := range c.entries {
			if now.After(exp) {
				delete(c.entries, k)
			}
		}
	}
	if exp, exists := c.entries[key]; exists && !now.After(exp) {
		return false
	}
	if len(c.entries) >= maxReplayEntries {
		return false
	}
	exp := now.Add(ttl)
	c.entries[key] = exp
	c.pushMin(replayExpiryItem{key: key, exp: exp})
	return true
}

func readAndRestoreBody(req *http.Request) ([]byte, bool) {
	if req == nil || req.Body == nil || req.Body == http.NoBody {
		return nil, true
	}
	var raw []byte
	var err error
	if req.ContentLength > 0 && req.ContentLength <= 64<<10 {
		buf := make([]byte, int(req.ContentLength)+1)
		n, rErr := io.ReadFull(req.Body, buf)
		switch {
		case rErr == nil:
			// Body exceeded declared ContentLength; drain remaining up to cap.
			rest, tailErr := io.ReadAll(io.LimitReader(req.Body, MaxSignedBodyBytes-int64(n)+1))
			if tailErr != nil {
				err = tailErr
			} else {
				raw = append(buf[:n], rest...)
			}
		case rErr == io.EOF || rErr == io.ErrUnexpectedEOF:
			raw = buf[:n]
		default:
			err = rErr
		}
	} else {
		raw, err = io.ReadAll(io.LimitReader(req.Body, MaxSignedBodyBytes+1))
	}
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

func sha256Raw(raw []byte) [sha256.Size]byte {
	if len(raw) == 0 {
		return emptyBodySHA256Bytes
	}
	return sha256.Sum256(raw)
}

func sha256Hex(raw []byte) string {
	if len(raw) == 0 {
		return emptyBodySHA256Hex
	}
	sum := sha256.Sum256(raw)
	var hexBuf [sha256.Size * 2]byte
	hex.Encode(hexBuf[:], sum[:])
	return string(hexBuf[:])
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
	var nonceHex [32]byte
	hex.Encode(nonceHex[:], nonceBuf[:])
	nonce := string(nonceHex[:])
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
	gotBodyHash := strings.TrimSpace(req.Header.Get(HeaderClusterBodySHA256))
	gotSig := strings.TrimSpace(req.Header.Get(HeaderClusterSig))
	if nodeID == "" || tsRaw == "" || len(nonce) < 16 || len(nonce) > 128 || len(gotBodyHash) != 64 || len(gotSig) != 64 {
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

	var gotBodyHexIn [64]byte
	copy(gotBodyHexIn[:], gotBodyHash)
	var gotBodySum [sha256.Size]byte
	if _, decErr := hex.Decode(gotBodySum[:], gotBodyHexIn[:]); decErr != nil {
		return "", false
	}

	rawBody, ok := readAndRestoreBody(req)
	if !ok {
		return "", false
	}
	actualBodySum := sha256Raw(rawBody)
	if subtle.ConstantTimeCompare(gotBodySum[:], actualBodySum[:]) != 1 {
		return "", false
	}

	var actualBodyHex [64]byte
	hex.Encode(actualBodyHex[:], actualBodySum[:])

	expectedRaw := computeRequestHMACBytes(req.Method, req.URL.Path, req.URL.RawQuery, nodeID, tsRaw, nonce, actualBodyHex[:], secret)
	var expectedHex [64]byte
	hex.Encode(expectedHex[:], expectedRaw[:])
	var gotSigBuf [64]byte
	copy(gotSigBuf[:], gotSig)
	if subtle.ConstantTimeCompare(gotSigBuf[:], expectedHex[:]) != 1 {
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
	sum := computeRequestHMACBytes(method, path, rawQuery, nodeID, ts, nonce, []byte(bodyHash), secret)
	var hexBuf [sha256.Size * 2]byte
	hex.Encode(hexBuf[:], sum[:])
	return string(hexBuf[:])
}

func computeRequestHMACBytes(method, path, rawQuery, nodeID, ts, nonce string, bodyHash []byte, secret string) [sha256.Size]byte {
	trimmedMethod := strings.TrimSpace(method)
	needLen := len(trimmedMethod) + len(path) + len(rawQuery) + len(nodeID) + len(ts) + len(nonce) + len(bodyHash) + 6

	bp := haScratchPool.Get().(*[]byte)
	buf := *bp
	if cap(buf) < needLen {
		buf = make([]byte, 0, needLen)
	} else {
		buf = buf[:0]
	}
	for i := 0; i < len(trimmedMethod); i++ {
		c := trimmedMethod[i]
		if c >= 'a' && c <= 'z' {
			c -= 'a' - 'A'
		}
		buf = append(buf, c)
	}
	buf = append(buf, '\n')
	buf = append(buf, path...)
	buf = append(buf, '\n')
	buf = append(buf, rawQuery...)
	buf = append(buf, '\n')
	buf = append(buf, nodeID...)
	buf = append(buf, '\n')
	buf = append(buf, ts...)
	buf = append(buf, '\n')
	buf = append(buf, nonce...)
	buf = append(buf, '\n')
	buf = append(buf, bodyHash...)

	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(buf)

	if cap(buf) <= 16<<10 {
		*bp = buf[:0]
		haScratchPool.Put(bp)
	}
	var sum [sha256.Size]byte
	mac.Sum(sum[:0])
	return sum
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

const (
	// DefaultPeerHeartbeatInterval is the periodic cluster_nodes heartbeat cadence.
	DefaultPeerHeartbeatInterval = 10 * time.Second
	// DefaultPeerLeaseTTL is the staleness window after which unrefreshed dynamic peers are evicted.
	DefaultPeerLeaseTTL = 35 * time.Second
)

// ResolveAdvertisePeerURL returns explicitPeerURL when valid, or auto-detects an internal
// http://<pod-or-lan-ip>:<port> URL so multi-replica Kubernetes / Docker deployments can
// route peer traffic without static FDBASE_CLUSTER_PEERS configuration.
func ResolveAdvertisePeerURL(explicitPeerURL, listenPort string) string {
	if norm := normalizePeerURL(explicitPeerURL); norm != "" {
		return norm
	}
	port := strings.TrimPrefix(strings.TrimSpace(listenPort), ":")
	if port == "" {
		port = "8080"
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return ""
	}
	for _, envKey := range []string{"POD_IP", "FDBASE_POD_IP", "HOST_IP"} {
		if ipStr := strings.TrimSpace(os.Getenv(envKey)); ipStr != "" {
			if ip := net.ParseIP(ipStr); ip != nil && !ip.IsUnspecified() && !ip.IsLoopback() {
				return "http://" + net.JoinHostPort(ip.String(), port)
			}
		}
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	var fallbackV6 string
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() || !ipNet.IP.IsGlobalUnicast() {
			continue
		}
		if v4 := ipNet.IP.To4(); v4 != nil {
			return "http://" + net.JoinHostPort(v4.String(), port)
		}
		if fallbackV6 == "" {
			fallbackV6 = "http://" + net.JoinHostPort(ipNet.IP.String(), port)
		}
	}
	return fallbackV6
}

// IsStaticPeer reports whether nodeID was explicitly seeded via static configuration.
func (r *PeerRegistry) IsStaticPeer(nodeID string) bool {
	if r == nil {
		return false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.staticPeers[strings.TrimSpace(nodeID)]
}

type peerHeartbeatSignalData struct {
	PeerURL    string `json:"peer_url"`
	Version    string `json:"version,omitempty"`
	DeployMode string `json:"deploy_mode,omitempty"`
}

// PeerDiscoveryConfig configures PG-backed dynamic cluster_nodes peer registration and eviction.
type PeerDiscoveryConfig struct {
	Pool       *pgxpool.Pool
	Bus        *ControlBus
	Peers      *PeerRegistry
	NodeID     string
	PeerURL    string
	Version    string
	DeployMode string
	Interval   time.Duration
	TTL        time.Duration
	Logger     *slog.Logger
}

// PeerDiscoveryLoop maintains this node's heartbeat in cluster_nodes, synchronizes live peers
// into PeerRegistry, and evicts expired dynamic peers after TTL.
type PeerDiscoveryLoop struct {
	cfg       PeerDiscoveryConfig
	startedAt time.Time
	unsubs    []func()
	stopOnce  sync.Once
	cancel    context.CancelFunc
	wg        sync.WaitGroup
}

// StartPeerDiscovery registers the local node in cluster_nodes, subscribes to fast ControlBus
// peer join/leave notifications, and runs periodic heartbeat + TTL eviction in the background.
func StartPeerDiscovery(ctx context.Context, cfg PeerDiscoveryConfig) (*PeerDiscoveryLoop, error) {
	if cfg.Pool == nil {
		return nil, ErrNilPool
	}
	cfg.NodeID = strings.TrimSpace(cfg.NodeID)
	if cfg.NodeID == "" && cfg.Peers != nil {
		cfg.NodeID = cfg.Peers.SelfID()
	}
	if cfg.NodeID == "" {
		cfg.NodeID = "fdbase-node-local"
	}
	if cfg.Peers == nil {
		if cfg.Bus != nil && cfg.Bus.Peers() != nil {
			cfg.Peers = cfg.Bus.Peers()
		} else {
			cfg.Peers = NewPeerRegistry(cfg.NodeID, cfg.PeerURL, nil)
		}
	}
	cfg.PeerURL = normalizePeerURL(cfg.PeerURL)
	if cfg.PeerURL != "" {
		cfg.Peers.UpsertPeerMeta(cfg.NodeID, cfg.PeerURL, cfg.Version, cfg.DeployMode)
	} else {
		cfg.Peers.SetSelfMeta(cfg.Version, cfg.DeployMode)
	}
	if cfg.Interval <= 0 {
		cfg.Interval = DefaultPeerHeartbeatInterval
	}
	if cfg.TTL <= 0 {
		cfg.TTL = DefaultPeerLeaseTTL
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}

	loopCtx, cancel := context.WithCancel(ctx)
	d := &PeerDiscoveryLoop{
		cfg:       cfg,
		startedAt: time.Now().UTC(),
		cancel:    cancel,
	}

	if cfg.Bus != nil {
		d.unsubs = append(d.unsubs,
			cfg.Bus.Subscribe(EventPeerHeartbeat, func(_ context.Context, sig ControlSignal) {
				if sig.Origin == "" || sig.Origin == cfg.NodeID {
					return
				}
				var p peerHeartbeatSignalData
				if len(sig.Data) > 0 {
					_ = json.Unmarshal(sig.Data, &p)
				}
				cfg.Peers.UpsertPeerMeta(sig.Origin, p.PeerURL, p.Version, p.DeployMode)
			}),
			cfg.Bus.Subscribe(EventPeerOffline, func(_ context.Context, sig ControlSignal) {
				if sig.Origin == "" || sig.Origin == cfg.NodeID || cfg.Peers.IsStaticPeer(sig.Origin) {
					return
				}
				cfg.Peers.RemovePeer(sig.Origin)
			}),
		)
	}

	// Perform initial synchronous heartbeat + peer table sync so peer resolution is ready immediately.
	if err := d.SyncOnce(loopCtx, true); err != nil {
		cfg.Logger.Warn("initial HA cluster_nodes sync failed; continuing in background", "node_id", cfg.NodeID, "error", err)
	}

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		ticker := time.NewTicker(cfg.Interval)
		defer ticker.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-ticker.C:
				if err := d.SyncOnce(loopCtx, false); err != nil && loopCtx.Err() == nil {
					cfg.Logger.Warn("periodic HA cluster_nodes heartbeat failed", "node_id", cfg.NodeID, "error", err)
				}
			}
		}
	}()
	return d, nil
}

// SyncOnce writes this node's heartbeat, sweeps expired cluster_nodes rows, and reconciles PeerRegistry.
func (d *PeerDiscoveryLoop) SyncOnce(ctx context.Context, announce bool) error {
	if d == nil || d.cfg.Pool == nil {
		return nil
	}
	now := time.Now().UTC()
	cutoff := now.Add(-d.cfg.TTL)

	if _, err := d.cfg.Pool.Exec(ctx, `
		INSERT INTO cluster_nodes (node_id, peer_url, version, deploy_mode, started_at, last_heartbeat_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (node_id) DO UPDATE
		SET peer_url          = EXCLUDED.peer_url,
		    version           = EXCLUDED.version,
		    deploy_mode       = EXCLUDED.deploy_mode,
		    last_heartbeat_at = EXCLUDED.last_heartbeat_at
	`, d.cfg.NodeID, d.cfg.PeerURL, strings.TrimSpace(d.cfg.Version), strings.TrimSpace(d.cfg.DeployMode), d.startedAt, now); err != nil {
		return err
	}

	_, _ = d.cfg.Pool.Exec(ctx, `
		DELETE FROM cluster_nodes
		WHERE last_heartbeat_at < $1 AND node_id <> $2
	`, cutoff, d.cfg.NodeID)

	rows, err := d.cfg.Pool.Query(ctx, `
		SELECT node_id, peer_url, version, deploy_mode
		FROM cluster_nodes
		WHERE last_heartbeat_at >= $1
	`, cutoff)
	if err != nil {
		return err
	}
	active := make(map[string]bool)
	for rows.Next() {
		var id, pURL, ver, mode string
		if sErr := rows.Scan(&id, &pURL, &ver, &mode); sErr != nil {
			rows.Close()
			return sErr
		}
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		active[id] = true
		d.cfg.Peers.UpsertPeerMeta(id, pURL, ver, mode)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	for _, snap := range d.cfg.Peers.Snapshot() {
		if snap.Self || d.cfg.Peers.IsStaticPeer(snap.NodeID) {
			continue
		}
		if !active[snap.NodeID] {
			d.cfg.Peers.RemovePeer(snap.NodeID)
		}
	}

	if announce && d.cfg.Bus != nil {
		data, _ := json.Marshal(peerHeartbeatSignalData{
			PeerURL:    d.cfg.PeerURL,
			Version:    strings.TrimSpace(d.cfg.Version),
			DeployMode: strings.TrimSpace(d.cfg.DeployMode),
		})
		_ = d.cfg.Bus.Publish(ctx, ControlSignal{
			Type:   EventPeerHeartbeat,
			Origin: d.cfg.NodeID,
			Data:   data,
		})
	}
	return nil
}

// Close unsubscribes ControlBus listeners, stops the background loop, removes this node's
// cluster_nodes row, and broadcasts EventPeerOffline best-effort.
func (d *PeerDiscoveryLoop) Close(ctx context.Context) error {
	if d == nil {
		return nil
	}
	d.stopOnce.Do(func() {
		for _, unsub := range d.unsubs {
			unsub()
		}
		if d.cancel != nil {
			d.cancel()
		}
		d.wg.Wait()
		if ctx == nil {
			ctx = context.Background()
		}
		cCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if d.cfg.Pool != nil {
			_, _ = d.cfg.Pool.Exec(cCtx, `DELETE FROM cluster_nodes WHERE node_id = $1`, d.cfg.NodeID)
		}
		if d.cfg.Bus != nil {
			_ = d.cfg.Bus.Publish(cCtx, ControlSignal{
				Type:   EventPeerOffline,
				Origin: d.cfg.NodeID,
			})
		}
	})
	return nil
}
