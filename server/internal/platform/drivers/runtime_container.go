package drivers

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	// DriverContainer identifies the OCI/Docker fdbase-runner container isolation RuntimeDriver.
	DriverContainer = "container"

	// DefaultContainerBinary is the default OCI CLI binary invoked by ContainerRuntime.
	DefaultContainerBinary = "docker"
	// DefaultRunnerImage is the default hardened fdbase-runner container image.
	DefaultRunnerImage = "fdbase-runner:latest"
	// DefaultContainerNetwork defaults to "none" for strict zero-egress sandbox isolation.
	DefaultContainerNetwork = "none"
	// DefaultContainerUID / DefaultContainerGID match fdbase-agent non-root UID/GID.
	DefaultContainerUID = 10002
	DefaultContainerGID = 10002
	// DefaultContainerPIDsLimit prevents fork bombs inside agent containers.
	DefaultContainerPIDsLimit = 128
	// DefaultContainerMemoryMB caps container memory by default (512 MiB).
	DefaultContainerMemoryMB = 512
	// DefaultContainerCPUs caps container CPU quota by default (1.0 vCPU).
	DefaultContainerCPUs = 1.0
	// DefaultContainerTmpfsSpec mounts a bounded non-executable /tmp inside read-only containers.
	DefaultContainerTmpfsSpec = "/tmp:rw,noexec,nosuid,size=64m"
	// ContainerNamePrefix namespaces all managed runner containers for precise kill/stop cleanup.
	ContainerNamePrefix = "fdbase-run-"
)

var (
	// ErrUnsafeMount is returned whenever a bind mount violates AllowedSpaceRoots,
	// targets sensitive host paths (/, /etc, .master.key), contains "..", or escapes via symlink.
	ErrUnsafeMount = errors.New("runtime: unsafe container bind mount rejected")
	// ErrInvalidContainerConfig is returned when container runtime or run spec parameters are invalid.
	ErrInvalidContainerConfig = errors.New("runtime: invalid container runtime config")
	// ErrContainerDaemonUnavailable is returned when the OCI binary or container daemon is unreachable.
	ErrContainerDaemonUnavailable = errors.New("runtime: container daemon unavailable")
	// ErrForbiddenImage is returned when the requested container image is not in AllowedImages.
	ErrForbiddenImage = errors.New("runtime: container image is not permitted by allowlist")

	// containerForbiddenEnvKeys strictly mirrors forbiddenChildEnvKeys with all control-plane secrets.
	containerForbiddenEnvKeys = map[string]struct{}{
		"FDBASE_MASTER_KEY":           {},
		"FDBASE_MASTER_KEY_PREV":      {},
		"DATABASE_URL":                {},
		"DATABASE_DIRECT_URL":         {},
		"FDBASE_DATABASE_URL":         {},
		"FDBASE_DATABASE_DIRECT_URL":  {},
		"FDBASE_S3_SECRET_KEY":        {},
		"FDBASE_S3_SECRET_ACCESS_KEY": {},
		"FDBASE_CLUSTER_SECRET":       {},
		"FDBASE_SETUP_TOKEN":          {},
		"FDBASE_BOOTSTRAP_TOKEN":      {},
		"FDBASE_REFINERY_API_KEY":     {},
		"FDBASE_ASR_API_KEY":          {},
	}

	// forbiddenHostMountPrefixes are unconditionally blocked even if misconfigured.
	forbiddenHostMountPrefixes = []string{
		"/etc",
		"/proc",
		"/sys",
		"/dev",
		"/boot",
		"/root",
		"/var/run/docker.sock",
		"/run/docker.sock",
	}

	// forbiddenContainerMountTargets block clobbering critical container system directories.
	forbiddenContainerMountTargets = []string{
		"/etc",
		"/proc",
		"/sys",
		"/dev",
		"/boot",
		"/root",
	}

	// safeCLIHostEnvKeys limits which host environment variables are visible to the OCI CLI itself.
	safeCLIHostEnvKeys = []string{
		"PATH",
		"HOME",
		"USER",
		"TMPDIR",
		"DOCKER_HOST",
		"DOCKER_CONTEXT",
		"DOCKER_TLS_VERIFY",
		"DOCKER_CERT_PATH",
		"CONTAINER_HOST",
		"XDG_RUNTIME_DIR",
	}
)

// Compile-time check ensuring ContainerRuntime satisfies RuntimeDriver.
var _ RuntimeDriver = (*ContainerRuntime)(nil)

// CommandExecutor abstracts exec.CommandContext for deterministic unit testing without a live daemon.
type CommandExecutor interface {
	CommandContext(ctx context.Context, name string, arg ...string) *exec.Cmd
}

// CommandExecutorFunc is a functional adapter implementing CommandExecutor.
type CommandExecutorFunc func(ctx context.Context, name string, arg ...string) *exec.Cmd

func (f CommandExecutorFunc) CommandContext(ctx context.Context, name string, arg ...string) *exec.Cmd {
	return f(ctx, name, arg...)
}

type execCommandExecutor struct{}

func (execCommandExecutor) CommandContext(ctx context.Context, name string, arg ...string) *exec.Cmd {
	return exec.CommandContext(ctx, name, arg...)
}

// MountSpec defines a host-to-container bind mount validated against AllowedSpaceRoots.
type MountSpec struct {
	HostPath      string `json:"host_path"`
	ContainerPath string `json:"container_path"`
	ReadOnly      bool   `json:"read_only,omitempty"`
}

// ContainerRuntimeConfig configures the OCI/Docker fdbase-runner container isolation driver.
type ContainerRuntimeConfig struct {
	Binary               string          `json:"binary,omitempty"`
	Image                string          `json:"image,omitempty"`
	AllowedImages        []string        `json:"allowed_images,omitempty"`
	AllowedSpaceRoots    []string        `json:"allowed_space_roots,omitempty"`
	Network              string          `json:"network,omitempty"`
	AgentUID             int             `json:"agent_uid,omitempty"`
	AgentGID             int             `json:"agent_gid,omitempty"`
	DefaultPIDsLimit     int             `json:"default_pids_limit,omitempty"`
	DefaultMemoryLimitMB int             `json:"default_memory_limit_mb,omitempty"`
	DefaultCPUs          float64         `json:"default_cpus,omitempty"`
	DefaultOOMScoreAdj   int             `json:"default_oom_score_adj,omitempty"`
	TmpfsSpec            string          `json:"tmpfs_spec,omitempty"`
	Runtime              string          `json:"runtime,omitempty"` // optional OCI runtime e.g. "runsc"
	CommandExecutor      CommandExecutor `json:"-"`
}

// RunSpec specifies one isolated OCI container invocation.
type RunSpec struct {
	ID               string            `json:"id,omitempty"`
	Image            string            `json:"image,omitempty"`
	Command          string            `json:"command"`
	Args             []string          `json:"args,omitempty"`
	WorkDir          string            `json:"work_dir,omitempty"`
	Mounts           []MountSpec       `json:"mounts,omitempty"`
	EnvWhitelist     map[string]string `json:"env_whitelist,omitempty"`
	MemoryLimitMB    int               `json:"memory_limit_mb,omitempty"`
	PIDsLimit        int               `json:"pids_limit,omitempty"`
	CPUs             float64           `json:"cpus,omitempty"`
	ChildOOMScoreAdj int               `json:"child_oom_score_adj,omitempty"`
	AgentUID         int               `json:"agent_uid,omitempty"`
	AgentGID         int               `json:"agent_gid,omitempty"`
	Network          string            `json:"network,omitempty"`
	Interactive      bool              `json:"interactive,omitempty"`
}

// SanitizeContainerID converts an arbitrary run ID into a safe OCI container name suffix.
func SanitizeContainerID(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	b.Grow(len(raw))
	lastDash := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') {
			b.WriteByte(ch)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
		if b.Len() >= 48 {
			break
		}
	}
	sanitized := strings.Trim(b.String(), "-")
	if sanitized == "" {
		return "run"
	}
	return sanitized
}

// FormatContainerName returns the canonical `--name fdbase-run-<sanitized-id>` identifier.
func FormatContainerName(runID string) string {
	return ContainerNamePrefix + SanitizeContainerID(runID)
}

func (c ContainerRuntimeConfig) withDefaults() ContainerRuntimeConfig {
	out := c
	if strings.TrimSpace(out.Binary) == "" {
		out.Binary = DefaultContainerBinary
	} else {
		out.Binary = strings.TrimSpace(out.Binary)
	}
	if strings.TrimSpace(out.Image) == "" {
		out.Image = DefaultRunnerImage
	} else {
		out.Image = strings.TrimSpace(out.Image)
	}
	if strings.TrimSpace(out.Network) == "" {
		out.Network = DefaultContainerNetwork
	} else {
		out.Network = strings.TrimSpace(out.Network)
	}
	if out.AgentUID == 0 {
		out.AgentUID = DefaultContainerUID
	}
	if out.AgentGID == 0 {
		out.AgentGID = DefaultContainerGID
	}
	if out.DefaultPIDsLimit == 0 {
		out.DefaultPIDsLimit = DefaultContainerPIDsLimit
	}
	if out.DefaultMemoryLimitMB == 0 {
		out.DefaultMemoryLimitMB = DefaultContainerMemoryMB
	}
	if out.DefaultCPUs == 0 {
		out.DefaultCPUs = DefaultContainerCPUs
	}
	if out.DefaultOOMScoreAdj == 0 {
		out.DefaultOOMScoreAdj = DefaultChildOOMScoreAdj
	}
	if strings.TrimSpace(out.TmpfsSpec) == "" {
		out.TmpfsSpec = DefaultContainerTmpfsSpec
	} else {
		out.TmpfsSpec = strings.TrimSpace(out.TmpfsSpec)
	}
	out.Runtime = strings.TrimSpace(out.Runtime)
	if out.CommandExecutor == nil {
		out.CommandExecutor = execCommandExecutor{}
	}
	return out
}

// BuildContainerArgs constructs hardened OCI/Docker `run` arguments from cfg and spec.
// It enforces non-root UID/GID, read-only rootfs, cap-drop=ALL, no-new-privileges,
// default --network=none, resource ceilings, strict bind-mount boundary validation,
// and control-plane secret environment variable blocking.
func BuildContainerArgs(cfg ContainerRuntimeConfig, spec RunSpec) ([]string, error) {
	eff := cfg.withDefaults()

	cmdName := strings.TrimSpace(spec.Command)
	if cmdName == "" {
		return nil, fmt.Errorf("%w: command is required", ErrInvalidContainerConfig)
	}

	image := strings.TrimSpace(spec.Image)
	if image == "" {
		image = eff.Image
	}
	if err := validateContainerImage(image, eff.AllowedImages); err != nil {
		return nil, err
	}

	uid := spec.AgentUID
	if uid == 0 {
		uid = eff.AgentUID
	}
	gid := spec.AgentGID
	if gid == 0 {
		gid = eff.AgentGID
	}
	if uid <= 0 || gid <= 0 {
		return nil, fmt.Errorf("%w: container user must be non-root (uid=%d gid=%d)", ErrInvalidContainerConfig, uid, gid)
	}

	pidsLimit := spec.PIDsLimit
	if pidsLimit == 0 {
		pidsLimit = eff.DefaultPIDsLimit
	}
	if pidsLimit <= 0 {
		return nil, fmt.Errorf("%w: pids_limit=%d must be positive", ErrInvalidContainerConfig, pidsLimit)
	}

	memMB := spec.MemoryLimitMB
	if memMB == 0 {
		memMB = eff.DefaultMemoryLimitMB
	}
	if memMB <= 0 {
		return nil, fmt.Errorf("%w: memory_limit_mb=%d must be positive", ErrInvalidContainerConfig, memMB)
	}

	cpus := spec.CPUs
	if cpus == 0 {
		cpus = eff.DefaultCPUs
	}
	if cpus <= 0 {
		return nil, fmt.Errorf("%w: cpus=%v must be positive", ErrInvalidContainerConfig, cpus)
	}

	oomAdj := spec.ChildOOMScoreAdj
	if oomAdj == 0 {
		oomAdj = eff.DefaultOOMScoreAdj
	}
	if oomAdj < 0 || oomAdj > 1000 {
		return nil, fmt.Errorf("%w: oom_score_adj=%d must be within [0, 1000]", ErrInvalidContainerConfig, oomAdj)
	}

	network := strings.TrimSpace(spec.Network)
	if network == "" {
		network = eff.Network
	}
	if err := validateContainerNetwork(network); err != nil {
		return nil, err
	}

	runID := strings.TrimSpace(spec.ID)
	if runID == "" {
		runID = uuid.NewString()
	}
	containerName := FormatContainerName(runID)

	canonicalRoots, err := canonicalizeAllowedRoots(eff.AllowedSpaceRoots)
	if err != nil {
		return nil, err
	}

	mountArgs := make([]string, 0, len(spec.Mounts)*2)
	for _, m := range spec.Mounts {
		resolvedHost, err := validateBindMount(m, canonicalRoots)
		if err != nil {
			return nil, err
		}
		mode := "rw"
		if m.ReadOnly {
			mode = "ro"
		}
		mountArgs = append(mountArgs, "-v", fmt.Sprintf("%s:%s:%s", resolvedHost, filepath.Clean(m.ContainerPath), mode))
	}

	if err := validateContainerEnvWhitelist(spec.EnvWhitelist); err != nil {
		return nil, err
	}

	workDir := strings.TrimSpace(spec.WorkDir)
	if workDir != "" {
		if err := validateContainerPath(workDir, false); err != nil {
			return nil, fmt.Errorf("%w: invalid container work_dir %q: %v", ErrInvalidContainerConfig, workDir, err)
		}
	}

	args := make([]string, 0, 28+len(mountArgs)+len(spec.EnvWhitelist)*2+len(spec.Args))
	args = append(args,
		"run",
		"--rm",
		"--name", containerName,
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges:true",
		"--network="+network,
		"--user", fmt.Sprintf("%d:%d", uid, gid),
		"--pids-limit", strconv.Itoa(pidsLimit),
		"--memory", fmt.Sprintf("%dm", memMB),
		"--cpus", strconv.FormatFloat(cpus, 'f', -1, 64),
		"--oom-score-adj="+strconv.Itoa(oomAdj),
		"--tmpfs", eff.TmpfsSpec,
	)

	if spec.Interactive {
		args = append(args, "-i")
	}
	if eff.Runtime != "" {
		if strings.HasPrefix(eff.Runtime, "-") || strings.ContainsAny(eff.Runtime, " \t\r\n") {
			return nil, fmt.Errorf("%w: invalid oci runtime %q", ErrInvalidContainerConfig, eff.Runtime)
		}
		args = append(args, "--runtime="+eff.Runtime)
	}
	if workDir != "" {
		args = append(args, "-w", filepath.Clean(workDir))
	}

	args = append(args, mountArgs...)

	if len(spec.EnvWhitelist) > 0 {
		keys := make([]string, 0, len(spec.EnvWhitelist))
		for k := range spec.EnvWhitelist {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			args = append(args, "-e", k+"="+spec.EnvWhitelist[k])
		}
	}

	args = append(args, image, cmdName)
	args = append(args, spec.Args...)
	return args, nil
}

func validateContainerImage(image string, allowlist []string) error {
	if image == "" || strings.HasPrefix(image, "-") || strings.ContainsAny(image, " \t\r\n\x00") {
		return fmt.Errorf("%w: invalid image %q", ErrInvalidContainerConfig, image)
	}
	if len(allowlist) > 0 {
		for _, allowed := range allowlist {
			if strings.TrimSpace(allowed) == image {
				return nil
			}
		}
		return fmt.Errorf("%w: %q", ErrForbiddenImage, image)
	}
	return nil
}

func validateContainerNetwork(network string) error {
	lower := strings.ToLower(strings.TrimSpace(network))
	if lower == "" || strings.HasPrefix(lower, "-") || strings.ContainsAny(lower, " \t\r\n\x00") {
		return fmt.Errorf("%w: invalid network %q", ErrInvalidContainerConfig, network)
	}
	if lower == "host" || strings.HasPrefix(lower, "container:") || strings.HasPrefix(lower, "ns:") {
		return fmt.Errorf("%w: network mode %q is forbidden", ErrInvalidContainerConfig, network)
	}
	return nil
}

func validateContainerEnvWhitelist(env map[string]string) error {
	for k := range env {
		trimmed := strings.TrimSpace(k)
		if trimmed == "" || strings.ContainsAny(trimmed, "= \t\r\n\x00") {
			return fmt.Errorf("%w: invalid env key %q", ErrInvalidContainerConfig, k)
		}
		upper := strings.ToUpper(trimmed)
		if _, banned := forbiddenChildEnvKeys[upper]; banned {
			return fmt.Errorf("%w: %s", ErrForbiddenEnvVar, k)
		}
		if _, banned := containerForbiddenEnvKeys[upper]; banned {
			return fmt.Errorf("%w: %s", ErrForbiddenEnvVar, k)
		}
	}
	return nil
}

func canonicalizeAllowedRoots(roots []string) ([]string, error) {
	out := make([]string, 0, len(roots))
	for _, raw := range roots {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if hasTraversalSegment(raw) || strings.ContainsAny(raw, "\x00:,") {
			return nil, fmt.Errorf("%w: invalid allowed space root %q", ErrUnsafeMount, raw)
		}
		abs, err := filepath.Abs(raw)
		if err != nil {
			return nil, fmt.Errorf("%w: resolve allowed root %q: %v", ErrUnsafeMount, raw, err)
		}
		resolved, err := resolvePathSafely(abs)
		if err != nil {
			return nil, fmt.Errorf("%w: resolve symlinks for allowed root %q: %v", ErrUnsafeMount, raw, err)
		}
		if resolved == string(filepath.Separator) || isForbiddenHostPath(resolved) {
			return nil, fmt.Errorf("%w: allowed root %q targets forbidden system path", ErrUnsafeMount, raw)
		}
		out = append(out, resolved)
	}
	return out, nil
}

func validateBindMount(m MountSpec, canonicalRoots []string) (string, error) {
	hostRaw := strings.TrimSpace(m.HostPath)
	containerRaw := strings.TrimSpace(m.ContainerPath)
	if hostRaw == "" || containerRaw == "" {
		return "", fmt.Errorf("%w: host_path and container_path are required", ErrUnsafeMount)
	}
	if strings.ContainsAny(hostRaw, "\x00:,") {
		return "", fmt.Errorf("%w: host_path %q contains illegal mount delimiter", ErrUnsafeMount, hostRaw)
	}
	if !filepath.IsAbs(hostRaw) {
		return "", fmt.Errorf("%w: host_path %q must be absolute", ErrUnsafeMount, hostRaw)
	}
	if hasTraversalSegment(hostRaw) {
		return "", fmt.Errorf("%w: host_path %q contains path traversal", ErrUnsafeMount, hostRaw)
	}
	if err := validateContainerPath(containerRaw, true); err != nil {
		return "", fmt.Errorf("%w: container_path %q: %v", ErrUnsafeMount, containerRaw, err)
	}

	cleanedHost := filepath.Clean(hostRaw)
	if cleanedHost == string(filepath.Separator) || isForbiddenHostPath(cleanedHost) {
		return "", fmt.Errorf("%w: host_path %q targets forbidden path", ErrUnsafeMount, hostRaw)
	}

	resolvedHost, err := resolvePathSafely(cleanedHost)
	if err != nil {
		return "", fmt.Errorf("%w: resolve host_path %q: %v", ErrUnsafeMount, hostRaw, err)
	}
	if resolvedHost == string(filepath.Separator) || isForbiddenHostPath(resolvedHost) {
		return "", fmt.Errorf("%w: resolved host_path %q targets forbidden path", ErrUnsafeMount, resolvedHost)
	}

	if len(canonicalRoots) == 0 {
		return "", fmt.Errorf("%w: no AllowedSpaceRoots configured; refusing mount %q", ErrUnsafeMount, hostRaw)
	}

	for _, root := range canonicalRoots {
		if pathWithinRoot(root, resolvedHost) {
			return resolvedHost, nil
		}
	}

	return "", fmt.Errorf("%w: host_path %q (resolved %q) is outside AllowedSpaceRoots", ErrUnsafeMount, hostRaw, resolvedHost)
}

func validateContainerPath(p string, blockSystemTargets bool) error {
	if strings.ContainsAny(p, "\x00:,") {
		return errors.New("contains illegal characters")
	}
	if !strings.HasPrefix(p, "/") {
		return errors.New("must be absolute")
	}
	if hasTraversalSegment(p) {
		return errors.New("contains path traversal")
	}
	cleaned := filepath.Clean(p)
	if blockSystemTargets {
		if cleaned == "/" {
			return errors.New("cannot mount over container root /")
		}
		for _, prefix := range forbiddenContainerMountTargets {
			if cleaned == prefix || strings.HasPrefix(cleaned, prefix+"/") {
				return fmt.Errorf("cannot mount over system path %s", prefix)
			}
		}
	}
	return nil
}

func hasTraversalSegment(p string) bool {
	normalized := strings.ReplaceAll(p, "\\", "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isForbiddenHostPath(p string) bool {
	cleaned := filepath.Clean(p)
	lower := strings.ToLower(cleaned)
	if cleaned == "/" {
		return true
	}
	if strings.Contains(lower, ".master.key") || strings.HasSuffix(lower, "docker.sock") || strings.HasSuffix(lower, "podman.sock") {
		return true
	}
	// Check both raw prefix and macOS /private prefix (e.g. /private/etc).
	candidates := []string{cleaned}
	if strings.HasPrefix(cleaned, "/private/") {
		candidates = append(candidates, strings.TrimPrefix(cleaned, "/private"))
	}
	for _, cand := range candidates {
		for _, prefix := range forbiddenHostMountPrefixes {
			if cand == prefix || strings.HasPrefix(cand, prefix+"/") {
				return true
			}
		}
	}
	return false
}

// resolvePathSafely resolves symlinks even when the leaf path does not yet exist on disk,
// by resolving the deepest existing ancestor and re-appending remaining clean components.
func resolvePathSafely(absPath string) (string, error) {
	cleaned := filepath.Clean(absPath)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	// Walk upward until an existing ancestor is found.
	cur := cleaned
	var tail []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned, nil
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{resolved}, tail...)
			return filepath.Clean(filepath.Join(parts...)), nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
}

func pathWithinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func buildSanitizedCLIEnv() []string {
	out := make([]string, 0, len(safeCLIHostEnvKeys))
	for _, k := range safeCLIHostEnvKeys {
		if v, ok := os.LookupEnv(k); ok {
			out = append(out, k+"="+v)
		}
	}
	return out
}

func classifyDaemonError(binary string, err error, stderrText string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w: OCI binary %q not found: %v", ErrContainerDaemonUnavailable, binary, err)
	}
	lower := strings.ToLower(stderrText + " " + err.Error())
	daemonMarkers := []string{
		"cannot connect to the docker daemon",
		"is the docker daemon running",
		"docker.sock",
		"podman.sock",
		"containerd.sock",
		"cannot connect to podman",
		"connection refused",
		"daemon is not running",
		"executable file not found",
	}
	for _, marker := range daemonMarkers {
		if strings.Contains(lower, marker) {
			return fmt.Errorf("%w: %s", ErrContainerDaemonUnavailable, strings.TrimSpace(stderrText))
		}
	}
	return err
}

// ContainerRuntime implements drivers.RuntimeDriver using OCI/Docker/Podman/nerdctl containers
// for strong multi-department tenant isolation (fdbase-runner).
type ContainerRuntime struct {
	cfg ContainerRuntimeConfig
}

// NewContainerRuntime constructs a ContainerRuntime with hardened FDBase defaults.
func NewContainerRuntime(cfg ContainerRuntimeConfig) *ContainerRuntime {
	return &ContainerRuntime{cfg: cfg.withDefaults()}
}

// Config returns the normalized ContainerRuntimeConfig.
func (r *ContainerRuntime) Config() ContainerRuntimeConfig {
	return r.cfg
}

// Name returns the runtime driver identifier ("docker", "podman", "runsc", or "container").
func (r *ContainerRuntime) Name() string {
	if strings.EqualFold(r.cfg.Runtime, DriverRunsc) {
		return DriverRunsc
	}
	base := strings.ToLower(filepath.Base(r.cfg.Binary))
	switch base {
	case DriverDocker:
		return DriverDocker
	case DriverPodman:
		return DriverPodman
	default:
		return DriverContainer
	}
}

// Capabilities advertises container isolation features supported by ContainerRuntime.
func (r *ContainerRuntime) Capabilities() RuntimeCapabilities {
	return RuntimeCapabilities{
		DriverName:                 r.Name(),
		SupportsDualUID:            true,
		SupportsProcessGroupKill:   true,
		SupportsOOMScoreAdj:        true,
		SupportsContainerIsolation: true,
	}
}

// CheckDaemon probes the configured OCI binary and daemon availability.
func (r *ContainerRuntime) CheckDaemon(ctx context.Context) error {
	cmd := r.cfg.CommandExecutor.CommandContext(ctx, r.cfg.Binary, "info", "--format", "{{.ServerVersion}}")
	cmd.Env = buildSanitizedCLIEnv()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return classifyDaemonError(r.cfg.Binary, err, stderr.String())
	}
	return nil
}

// Spawn satisfies drivers.RuntimeDriver by translating ProcessConfig into a hardened RunSpec
// and launching an isolated OCI container. If cfg.WorkDir is set, it is validated against
// AllowedSpaceRoots and bind-mounted to /workspace inside the container.
func (r *ContainerRuntime) Spawn(ctx context.Context, cfg ProcessConfig) (ProcessHandle, error) {
	if cfg.AgentUID == 0 {
		cfg.AgentUID = r.cfg.AgentUID
	}
	if cfg.AgentGID == 0 {
		cfg.AgentGID = r.cfg.AgentGID
	}
	if cfg.ChildOOMScoreAdj == 0 {
		cfg.ChildOOMScoreAdj = r.cfg.DefaultOOMScoreAdj
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}

	spec := RunSpec{
		ID:               uuid.NewString(),
		Image:            r.cfg.Image,
		Command:          cfg.Command,
		Args:             cfg.Args,
		EnvWhitelist:     cfg.EnvWhitelist,
		MemoryLimitMB:    cfg.MemoryLimitMB,
		ChildOOMScoreAdj: cfg.ChildOOMScoreAdj,
		AgentUID:         cfg.AgentUID,
		AgentGID:         cfg.AgentGID,
		Interactive:      true,
	}
	if strings.TrimSpace(cfg.WorkDir) != "" {
		spec.Mounts = []MountSpec{
			{
				HostPath:      cfg.WorkDir,
				ContainerPath: "/workspace",
				ReadOnly:      false,
			},
		}
		spec.WorkDir = "/workspace"
	}

	return r.Start(ctx, spec)
}

// Start validates spec, builds hardened OCI args, and starts the container subprocess.
func (r *ContainerRuntime) Start(ctx context.Context, spec RunSpec) (*ContainerHandle, error) {
	if strings.TrimSpace(spec.ID) == "" {
		spec.ID = uuid.NewString()
	}
	containerName := FormatContainerName(spec.ID)

	args, err := BuildContainerArgs(r.cfg, spec)
	if err != nil {
		return nil, err
	}

	cmd := r.cfg.CommandExecutor.CommandContext(ctx, r.cfg.Binary, args...)
	cmd.Env = buildSanitizedCLIEnv()

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("runtime(container): stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("runtime(container): stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("runtime(container): stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return nil, classifyDaemonError(r.cfg.Binary, err, "")
	}

	return &ContainerHandle{
		runtime:       r,
		containerName: containerName,
		cmd:           cmd,
		stdin:         stdin,
		stdout:        stdout,
		stderr:        stderr,
	}, nil
}

// Stop gracefully stops a named container via `<binary> stop -t <timeout> <name>`.
func (r *ContainerRuntime) Stop(ctx context.Context, containerName string, timeoutSeconds int) error {
	name := strings.TrimSpace(containerName)
	if name == "" || !strings.HasPrefix(name, ContainerNamePrefix) {
		return fmt.Errorf("%w: refusing to stop unmanaged container %q", ErrInvalidContainerConfig, containerName)
	}
	if timeoutSeconds <= 0 {
		timeoutSeconds = 5
	}
	cmd := r.cfg.CommandExecutor.CommandContext(ctx, r.cfg.Binary, "stop", "-t", strconv.Itoa(timeoutSeconds), name)
	cmd.Env = buildSanitizedCLIEnv()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return classifyDaemonError(r.cfg.Binary, err, stderr.String())
	}
	return nil
}

// Kill forcefully terminates a named container via `<binary> kill <name>`.
func (r *ContainerRuntime) Kill(ctx context.Context, containerName string) error {
	name := strings.TrimSpace(containerName)
	if name == "" || !strings.HasPrefix(name, ContainerNamePrefix) {
		return fmt.Errorf("%w: refusing to kill unmanaged container %q", ErrInvalidContainerConfig, containerName)
	}
	cmd := r.cfg.CommandExecutor.CommandContext(ctx, r.cfg.Binary, "kill", name)
	cmd.Env = buildSanitizedCLIEnv()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return classifyDaemonError(r.cfg.Binary, err, stderr.String())
	}
	return nil
}

// Wait awaits completion of a ContainerHandle, respecting ctx cancellation.
func (r *ContainerRuntime) Wait(ctx context.Context, handle *ContainerHandle) error {
	if handle == nil {
		return fmt.Errorf("%w: nil container handle", ErrInvalidContainerConfig)
	}
	done := make(chan error, 1)
	go func() {
		done <- handle.Wait()
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		_ = handle.KillTree()
		return ctx.Err()
	}
}

// ContainerHandle manages a running isolated OCI container and satisfies drivers.ProcessHandle.
type ContainerHandle struct {
	runtime       *ContainerRuntime
	containerName string
	cmd           *exec.Cmd
	stdin         io.WriteCloser
	stdout        io.ReadCloser
	stderr        io.ReadCloser

	waitOnce sync.Once
	waitErr  error
}

// ContainerName returns the exact `--name fdbase-run-<sanitized-id>` identifier.
func (h *ContainerHandle) ContainerName() string { return h.containerName }

// PID returns the local OCI CLI wrapper process PID.
func (h *ContainerHandle) PID() int {
	if h == nil || h.cmd == nil || h.cmd.Process == nil {
		return 0
	}
	return h.cmd.Process.Pid
}

func (h *ContainerHandle) Stdin() io.WriteCloser { return h.stdin }
func (h *ContainerHandle) Stdout() io.ReadCloser { return h.stdout }
func (h *ContainerHandle) Stderr() io.ReadCloser { return h.stderr }

// Wait waits for the container run command to exit. Safe to call multiple times.
func (h *ContainerHandle) Wait() error {
	if h == nil || h.cmd == nil {
		return nil
	}
	h.waitOnce.Do(func() {
		h.waitErr = h.cmd.Wait()
	})
	return h.waitErr
}

// Stop gracefully stops the managed container.
func (h *ContainerHandle) Stop(ctx context.Context, timeoutSeconds int) error {
	if h == nil || h.runtime == nil {
		return nil
	}
	return h.runtime.Stop(ctx, h.containerName, timeoutSeconds)
}

// KillTree forcefully kills the container via `<binary> kill <name>` and cleans up the wrapper process.
func (h *ContainerHandle) KillTree() error {
	if h == nil {
		return nil
	}
	var killErr error
	if h.runtime != nil && h.containerName != "" {
		killCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		killErr = h.runtime.Kill(killCtx, h.containerName)
	}
	if h.cmd != nil && h.cmd.Process != nil {
		if err := h.cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) && killErr == nil {
			killErr = err
		}
	}
	return killErr
}
