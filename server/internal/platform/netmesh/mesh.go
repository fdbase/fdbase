package netmesh

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
	"encoding/json"
)

// MeshState represents the lifecycle state of the lazy Tailscale/Headscale control plane.
type MeshState string

const (
	StateDisabled   MeshState = "disabled"
	StateConnecting MeshState = "connecting"
	StateConnected  MeshState = "connected"
	StateError      MeshState = "error"
)

var (
	// ErrInvalidConfig indicates invalid MeshConfig fields (e.g. malformed control_url, hostname, or port).
	ErrInvalidConfig = errors.New("netmesh: invalid configuration")
	// ErrTailscaleUnavailable indicates the local tailscale CLI binary is not installed or unreachable.
	ErrTailscaleUnavailable = errors.New("netmesh: tailscale cli unavailable")

	hostnameLabelRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
)

// MeshConfig configures the Tailscale / Headscale mesh overlay.
// AuthKey is write-only in memory and is never echoed in MeshStatus.
type MeshConfig struct {
	Enabled       bool   `json:"enabled"`
	ControlURL    string `json:"control_url,omitempty"`
	Hostname      string `json:"hostname,omitempty"`
	AuthKey       string `json:"auth_key,omitempty"`
	AdvertisePort int    `json:"advertise_port,omitempty"`
}

// MeshStatus describes the sanitized runtime state of the mesh controller.
// It never exposes AuthKey plaintext; callers inspect HasAuthKey instead.
type MeshStatus struct {
	Enabled       bool       `json:"enabled"`
	State         MeshState  `json:"state"`
	Backend       string     `json:"backend"`
	ControlURL    string     `json:"control_url,omitempty"`
	Hostname      string     `json:"hostname,omitempty"`
	MagicDNS      string     `json:"magic_dns,omitempty"`
	TailnetIPs    []string   `json:"tailnet_ips"`
	AdvertisePort int        `json:"advertise_port,omitempty"`
	HasAuthKey    bool       `json:"has_auth_key"`
	PeerCount     int        `json:"peer_count"`
	LastError     string     `json:"last_error,omitempty"`
	ConnectedAt   *time.Time `json:"connected_at,omitempty"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

// BackendSession is returned by a DialerBackend upon Connect or Probe.
type BackendSession struct {
	State      MeshState
	MagicDNS   string
	TailnetIPs []string
	PeerCount  int
}

// DialerBackend abstracts the underlying Tailscale/Headscale transport so FDBase avoids
// pulling hundreds of megabytes of tailscale.com dependencies into the default binary.
// Implementations MUST NOT spawn goroutines or dial the network until Connect is called.
type DialerBackend interface {
	Name() string
	Connect(ctx context.Context, cfg MeshConfig) (BackendSession, error)
	Disconnect(ctx context.Context) error
	Probe(ctx context.Context) (BackendSession, error)
}

// Option customizes MeshController initialization.
type Option func(*MeshController)

// WithBackend injects a custom DialerBackend (defaults to lazy EmbeddedBackend).
func WithBackend(b DialerBackend) Option {
	return func(c *MeshController) {
		if b != nil {
			c.backend = b
		}
	}
}

// WithClock overrides time.Now for deterministic tests.
func WithClock(nowFn func() time.Time) Option {
	return func(c *MeshController) {
		if nowFn != nil {
			c.now = nowFn
		}
	}
}

// MeshController manages the lazy-loaded Tailscale/Headscale control plane.
// When disabled (the default), it maintains zero background goroutines, zero open sockets,
// zero subprocess probes, and minimal memory footprint.
type MeshController struct {
	mu          sync.RWMutex
	backend     DialerBackend
	now         func() time.Time
	enabled     bool
	state       MeshState
	controlURL  string
	hostname    string
	authKey     string // memory-only, cleared on disable/stop, never exposed via GetStatus
	advertise   int
	magicDNS    string
	tailnetIPs  []string
	peerCount   int
	lastError   string
	connectedAt *time.Time
	updatedAt   time.Time
}

// NewMeshController initializes a disabled MeshController with zero background goroutines
// and zero network activity.
func NewMeshController(opts ...Option) *MeshController {
	nowFn := func() time.Time { return time.Now().UTC() }
	ctrl := &MeshController{
		now:   nowFn,
		state: StateDisabled,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(ctrl)
		}
	}
	ctrl.updatedAt = ctrl.now()
	return ctrl
}

// GetStatus returns a sanitized snapshot of the controller state without spawning goroutines
// or performing network I/O.
func (c *MeshController) GetStatus() MeshStatus {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.snapshotLocked()
}

// Configure applies cfg to the mesh controller.
// When cfg.Enabled is false, any active backend session is immediately disconnected and
// in-memory credentials/resources are released back to StateDisabled.
// When cfg.Enabled is true, the backend is lazily initialized and connected.
func (c *MeshController) Configure(ctx context.Context, cfg MeshConfig) (MeshStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	normCfg, err := validateAndNormalizeConfig(cfg)
	if err != nil {
		return c.GetStatus(), err
	}

	if !normCfg.Enabled {
		if stopErr := c.Stop(ctx); stopErr != nil {
			return c.GetStatus(), stopErr
		}
		return c.GetStatus(), nil
	}

	c.mu.Lock()
	if c.backend == nil {
		// Lazy initialization: instantiate default backend only on first enable.
		c.backend = NewEmbeddedBackend()
	}
	backend := c.backend
	effectiveAuthKey := normCfg.AuthKey
	if effectiveAuthKey == "" && c.enabled && c.authKey != "" {
		// Keep existing in-memory AuthKey when updating non-secret fields while already enabled.
		effectiveAuthKey = c.authKey
	}
	normCfg.AuthKey = effectiveAuthKey
	c.enabled = true
	c.state = StateConnecting
	c.controlURL = normCfg.ControlURL
	c.hostname = normCfg.Hostname
	c.authKey = effectiveAuthKey
	c.advertise = normCfg.AdvertisePort
	c.lastError = ""
	c.updatedAt = c.now()
	c.mu.Unlock()

	session, connErr := backend.Connect(ctx, normCfg)

	c.mu.Lock()
	defer c.mu.Unlock()

	// If Stop() raced and disabled the controller while Connect was in-flight, keep disabled.
	if !c.enabled {
		_ = backend.Disconnect(context.Background())
		return c.snapshotLocked(), nil
	}

	now := c.now()
	c.updatedAt = now
	if connErr != nil {
		c.state = StateError
		c.magicDNS = ""
		c.tailnetIPs = nil
		c.peerCount = 0
		c.connectedAt = nil
		c.lastError = redactMeshSecret(connErr.Error(), effectiveAuthKey)
		return c.snapshotLocked(), connErr
	}

	state := session.State
	if state != StateConnected && state != StateConnecting {
		state = StateConnected
	}
	c.state = state
	c.magicDNS = strings.TrimSuffix(strings.TrimSpace(session.MagicDNS), ".")
	c.tailnetIPs = cloneStrings(session.TailnetIPs)
	c.peerCount = session.PeerCount
	c.lastError = ""
	if state == StateConnected {
		t := now
		c.connectedAt = &t
	} else {
		c.connectedAt = nil
	}
	return c.snapshotLocked(), nil
}

// Refresh probes the active backend for updated MagicDNS/peer status.
// When disabled, Refresh is a zero-cost no-op returning the disabled status.
func (c *MeshController) Refresh(ctx context.Context) (MeshStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.RLock()
	if !c.enabled || c.backend == nil {
		st := c.snapshotLocked()
		c.mu.RUnlock()
		return st, nil
	}
	backend := c.backend
	authKey := c.authKey
	c.mu.RUnlock()

	session, err := backend.Probe(ctx)

	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.enabled {
		return c.snapshotLocked(), nil
	}
	now := c.now()
	c.updatedAt = now
	if err != nil {
		c.state = StateError
		c.lastError = redactMeshSecret(err.Error(), authKey)
		return c.snapshotLocked(), err
	}
	if session.State != "" {
		c.state = session.State
	}
	c.magicDNS = strings.TrimSuffix(strings.TrimSpace(session.MagicDNS), ".")
	c.tailnetIPs = cloneStrings(session.TailnetIPs)
	c.peerCount = session.PeerCount
	c.lastError = ""
	if c.state == StateConnected && c.connectedAt == nil {
		t := now
		c.connectedAt = &t
	}
	return c.snapshotLocked(), nil
}

// Stop disconnects any active mesh session, clears in-memory auth keys and runtime state,
// and returns the controller to StateDisabled. Safe to call repeatedly (idempotent).
func (c *MeshController) Stop(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}

	c.mu.Lock()
	wasEnabled := c.enabled
	backend := c.backend
	c.enabled = false
	c.state = StateDisabled
	c.authKey = ""
	c.magicDNS = ""
	c.tailnetIPs = nil
	c.peerCount = 0
	c.lastError = ""
	c.connectedAt = nil
	c.updatedAt = c.now()
	c.mu.Unlock()

	if wasEnabled && backend != nil {
		return backend.Disconnect(ctx)
	}
	return nil
}

func (c *MeshController) snapshotLocked() MeshStatus {
	backendName := "none"
	if c.backend != nil {
		backendName = c.backend.Name()
	}
	ips := make([]string, len(c.tailnetIPs))
	copy(ips, c.tailnetIPs)
	var connAt *time.Time
	if c.connectedAt != nil {
		t := *c.connectedAt
		connAt = &t
	}
	return MeshStatus{
		Enabled:       c.enabled,
		State:         c.state,
		Backend:       backendName,
		ControlURL:    c.controlURL,
		Hostname:      c.hostname,
		MagicDNS:      c.magicDNS,
		TailnetIPs:    ips,
		AdvertisePort: c.advertise,
		HasAuthKey:    c.authKey != "",
		PeerCount:     c.peerCount,
		LastError:     c.lastError,
		ConnectedAt:   connAt,
		UpdatedAt:     c.updatedAt,
	}
}

func validateAndNormalizeConfig(cfg MeshConfig) (MeshConfig, error) {
	out := MeshConfig{
		Enabled:       cfg.Enabled,
		ControlURL:    strings.TrimSpace(cfg.ControlURL),
		Hostname:      strings.ToLower(strings.TrimSpace(cfg.Hostname)),
		AuthKey:       strings.TrimSpace(cfg.AuthKey),
		AdvertisePort: cfg.AdvertisePort,
	}
	if !out.Enabled {
		return out, nil
	}
	if out.ControlURL != "" {
		u, err := url.Parse(out.ControlURL)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return MeshConfig{}, fmt.Errorf("%w: control_url must be a valid http or https URL", ErrInvalidConfig)
		}
		out.ControlURL = strings.TrimRight(u.String(), "/")
	}
	if out.Hostname == "" {
		out.Hostname = "fdbase"
	}
	if !hostnameLabelRe.MatchString(out.Hostname) {
		return MeshConfig{}, fmt.Errorf("%w: hostname must be a valid DNS label [a-z0-9-]", ErrInvalidConfig)
	}
	if out.AdvertisePort < 0 || out.AdvertisePort > 65535 {
		return MeshConfig{}, fmt.Errorf("%w: advertise_port must be between 0 and 65535", ErrInvalidConfig)
	}
	return out, nil
}

func redactMeshSecret(msg, secret string) string {
	if secret == "" {
		return msg
	}
	return strings.ReplaceAll(msg, secret, "[REDACTED_AUTH_KEY]")
}

func cloneStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}

// ============================================================================
// Built-in lightweight state-machine DialerBackend (zero goroutines / zero heavy deps)
// ============================================================================

// EmbeddedBackend is the default pure-Go lightweight control-plane state machine.
// When AuthKey is provided it transitions immediately to StateConnected with a deterministic
// MagicDNS address; without AuthKey it enters StateConnecting awaiting interactive auth.
type EmbeddedBackend struct {
	mu      sync.RWMutex
	active  bool
	session BackendSession
}

// NewEmbeddedBackend constructs an idle EmbeddedBackend with zero background goroutines.
func NewEmbeddedBackend() *EmbeddedBackend {
	return &EmbeddedBackend{}
}

func (b *EmbeddedBackend) Name() string { return "embedded" }

func (b *EmbeddedBackend) Connect(ctx context.Context, cfg MeshConfig) (BackendSession, error) {
	if err := ctx.Err(); err != nil {
		return BackendSession{}, err
	}
	domain := deriveMagicDNSDomain(cfg.ControlURL)
	magicDNS := cfg.Hostname + "." + domain

	state := StateConnecting
	ips := []string{}
	if cfg.AuthKey != "" {
		state = StateConnected
		ips = []string{"100.64.0.1"}
	}

	sess := BackendSession{
		State:      state,
		MagicDNS:   magicDNS,
		TailnetIPs: ips,
		PeerCount:  0,
	}

	b.mu.Lock()
	b.active = true
	b.session = sess
	b.mu.Unlock()
	return sess, nil
}

func (b *EmbeddedBackend) Disconnect(_ context.Context) error {
	b.mu.Lock()
	b.active = false
	b.session = BackendSession{}
	b.mu.Unlock()
	return nil
}

func (b *EmbeddedBackend) Probe(ctx context.Context) (BackendSession, error) {
	if err := ctx.Err(); err != nil {
		return BackendSession{}, err
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	if !b.active {
		return BackendSession{State: StateDisabled}, nil
	}
	return b.session, nil
}

func deriveMagicDNSDomain(controlURL string) string {
	if strings.TrimSpace(controlURL) == "" {
		return "ts.net"
	}
	u, err := url.Parse(controlURL)
	if err != nil || u.Hostname() == "" {
		return "headscale.internal"
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "localhost" || host == "127.0.0.1" {
		return "headscale.local"
	}
	return host
}

// ============================================================================
// Optional local Tailscale CLI adapter (`tailscale status --json`)
// ============================================================================

// TailscaleCLIBackend probes a host-installed `tailscale` CLI (`tailscale status --json`)
// lazily on Connect/Probe without pulling tailscale.com Go modules into the binary.
type TailscaleCLIBackend struct {
	binPath string
	mu      sync.RWMutex
	last    BackendSession
}

// NewTailscaleCLIBackend creates a lazy CLI adapter (default binary "tailscale").
// Does NOT execute any subprocess during construction.
func NewTailscaleCLIBackend(binPath string) *TailscaleCLIBackend {
	return &TailscaleCLIBackend{binPath: strings.TrimSpace(binPath)}
}

func (b *TailscaleCLIBackend) Name() string { return "tailscale-cli" }

func (b *TailscaleCLIBackend) Connect(ctx context.Context, _ MeshConfig) (BackendSession, error) {
	return b.Probe(ctx)
}

func (b *TailscaleCLIBackend) Disconnect(_ context.Context) error {
	b.mu.Lock()
	b.last = BackendSession{}
	b.mu.Unlock()
	return nil
}

func (b *TailscaleCLIBackend) Probe(ctx context.Context) (BackendSession, error) {
	bin := b.binPath
	if bin == "" {
		bin = "tailscale"
	}
	resolved, err := exec.LookPath(bin)
	if err != nil {
		return BackendSession{}, fmt.Errorf("%w: %v", ErrTailscaleUnavailable, err)
	}

	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, resolved, "status", "--json")
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return BackendSession{}, fmt.Errorf("%w: %s", ErrTailscaleUnavailable, strings.TrimSpace(stderr.String()))
	}

	sess, err := parseTailscaleStatusJSON(stdout.Bytes())
	if err != nil {
		return BackendSession{}, err
	}
	b.mu.Lock()
	b.last = sess
	b.mu.Unlock()
	return sess, nil
}

func parseTailscaleStatusJSON(raw []byte) (BackendSession, error) {
	var doc struct {
		BackendState string `json:"BackendState"`
		Self         struct {
			DNSName      string   `json:"DNSName"`
			TailscaleIPs []string `json:"TailscaleIPs"`
		} `json:"Self"`
		Peer map[string]json.RawMessage `json:"Peer"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return BackendSession{}, fmt.Errorf("netmesh: parse tailscale status json: %w", err)
	}

	state := StateConnecting
	switch strings.ToLower(strings.TrimSpace(doc.BackendState)) {
	case "running":
		state = StateConnected
	case "stopped", "nocontrol":
		state = StateDisabled
	default:
		state = StateConnecting
	}

	return BackendSession{
		State:      state,
		MagicDNS:   strings.TrimSuffix(strings.TrimSpace(doc.Self.DNSName), "."),
		TailnetIPs: cloneStrings(doc.Self.TailscaleIPs),
		PeerCount:  len(doc.Peer),
	}, nil
}
