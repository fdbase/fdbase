package updater

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	ErrInvalidSemVer   = errors.New("updater: invalid semver")
	ErrUnknownChannel  = errors.New("updater: unknown update channel")
	ErrUnknownVersion  = errors.New("updater: unknown target version")
	ErrUpgradeCycle    = errors.New("updater: upgrade graph cycle detected")
)

// SemVer represents a parsed Semantic Version (major.minor.patch[-prerelease][+build]).
type SemVer struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease string
	Build      string
}

// ParseSemVer parses a version string such as "0.3.0", "v0.5.0-rc.1", or "0.3.0-dev".
func ParseSemVer(raw string) (SemVer, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	if s == "" {
		return SemVer{}, fmt.Errorf("%w: empty version", ErrInvalidSemVer)
	}

	var build string
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		build = s[idx+1:]
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}

	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return SemVer{}, fmt.Errorf("%w: %q", ErrInvalidSemVer, raw)
	}
	major, err := strconv.Atoi(parts[0])
	if err != nil || major < 0 {
		return SemVer{}, fmt.Errorf("%w: %q", ErrInvalidSemVer, raw)
	}
	minor, err := strconv.Atoi(parts[1])
	if err != nil || minor < 0 {
		return SemVer{}, fmt.Errorf("%w: %q", ErrInvalidSemVer, raw)
	}
	patch := 0
	if len(parts) == 3 {
		patch, err = strconv.Atoi(parts[2])
		if err != nil || patch < 0 {
			return SemVer{}, fmt.Errorf("%w: %q", ErrInvalidSemVer, raw)
		}
	}
	return SemVer{
		Major:      major,
		Minor:      minor,
		Patch:      patch,
		Prerelease: pre,
		Build:      build,
	}, nil
}

// String formats SemVer canonically without leading "v".
func (v SemVer) String() string {
	base := fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
	if v.Prerelease != "" {
		base += "-" + v.Prerelease
	}
	if v.Build != "" {
		base += "+" + v.Build
	}
	return base
}

// Compare compares v with other according to SemVer 2.0.0 (-1 if v < other, 0 if equal, 1 if v > other).
func (v SemVer) Compare(other SemVer) int {
	if v.Major != other.Major {
		return cmpInt(v.Major, other.Major)
	}
	if v.Minor != other.Minor {
		return cmpInt(v.Minor, other.Minor)
	}
	if v.Patch != other.Patch {
		return cmpInt(v.Patch, other.Patch)
	}
	// Release > prerelease.
	if v.Prerelease == "" && other.Prerelease == "" {
		return 0
	}
	if v.Prerelease == "" {
		return 1
	}
	if other.Prerelease == "" {
		return -1
	}
	return comparePrerelease(v.Prerelease, other.Prerelease)
}

// CompareSemVer compares two version strings. Returns 0 if equal, -1 if a < b, 1 if a > b.
func CompareSemVer(a, b string) (int, error) {
	va, err := ParseSemVer(a)
	if err != nil {
		return 0, err
	}
	vb, err := ParseSemVer(b)
	if err != nil {
		return 0, err
	}
	return va.Compare(vb), nil
}

// MatchRange checks if version satisfies a comma- or space-separated constraint expression
// (e.g. "<0.5.0", ">=0.3.0, <0.5.0", "=0.4.1").
func MatchRange(version, expr string) bool {
	v, err := ParseSemVer(version)
	if err != nil {
		return false
	}
	expr = strings.TrimSpace(expr)
	if expr == "" || expr == "*" {
		return true
	}
	normalized := strings.ReplaceAll(expr, ",", " ")
	clauses := strings.Fields(normalized)
	if len(clauses) == 0 {
		return false
	}
	for _, c := range clauses {
		op := "="
		target := c
		switch {
		case strings.HasPrefix(c, ">="):
			op = ">="
			target = c[2:]
		case strings.HasPrefix(c, "<="):
			op = "<="
			target = c[2:]
		case strings.HasPrefix(c, ">"):
			op = ">"
			target = c[1:]
		case strings.HasPrefix(c, "<"):
			op = "<"
			target = c[1:]
		case strings.HasPrefix(c, "=="):
			op = "="
			target = c[2:]
		case strings.HasPrefix(c, "="):
			op = "="
			target = c[1:]
		}
		tv, err := ParseSemVer(target)
		if err != nil {
			return false
		}
		cmp := v.Compare(tv)
		switch op {
		case "<":
			if !(cmp < 0) {
				return false
			}
		case "<=":
			if !(cmp <= 0) {
				return false
			}
		case ">":
			if !(cmp > 0) {
				return false
			}
		case ">=":
			if !(cmp >= 0) {
				return false
			}
		case "=":
			if cmp != 0 {
				return false
			}
		}
	}
	return true
}

func comparePrerelease(a, b string) int {
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	n := len(pa)
	if len(pb) < n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		if pa[i] == pb[i] {
			continue
		}
		na, errA := strconv.Atoi(pa[i])
		nb, errB := strconv.Atoi(pb[i])
		switch {
		case errA == nil && errB == nil:
			return cmpInt(na, nb)
		case errA == nil:
			return -1 // numeric identifiers have lower precedence than non-numeric
		case errB == nil:
			return 1
		default:
			if pa[i] < pb[i] {
				return -1
			}
			return 1
		}
	}
	return cmpInt(len(pa), len(pb))
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// RolloutBucket computes a deterministic, zero-telemetry bucket in [0, 99] from
// the instance's local-only salt and the release's bucket salt (or target version).
func RolloutBucket(instanceSalt, bucketSalt string) int {
	sum := sha256.Sum256([]byte(strings.TrimSpace(instanceSalt) + ":" + strings.TrimSpace(bucketSalt)))
	return int(binary.BigEndian.Uint32(sum[:4]) % 100)
}

// InRollout reports whether an instance with instanceSalt falls inside percentage (0..100).
func InRollout(instanceSalt, targetVersion, bucketSalt string, percentage int) bool {
	if percentage >= 100 {
		return true
	}
	if percentage <= 0 {
		return false
	}
	salt := strings.TrimSpace(bucketSalt)
	if salt == "" {
		salt = "rel-" + strings.TrimSpace(targetVersion)
	}
	return RolloutBucket(instanceSalt, salt) < percentage
}

// EnsureLocalSalt loads a persistent 16-byte random hex salt from filePath, generating
// and saving one with 0600 permissions if absent. This salt NEVER leaves the instance.
func EnsureLocalSalt(filePath string) (string, error) {
	if raw, err := os.ReadFile(filePath); err == nil {
		if trimmed := strings.TrimSpace(string(raw)); len(trimmed) >= 16 {
			return trimmed, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(filePath), 0o750); err != nil {
		return "", err
	}
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	salt := hex.EncodeToString(buf[:])
	tmp := filePath + ".tmp"
	if err := os.WriteFile(tmp, []byte(salt+"\n"), 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, filePath); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return salt, nil
}

// ResolveOptions configures upgrade plan computation.
type ResolveOptions struct {
	CurrentVersion string
	Channel        string
	TargetVersion  string // optional explicit target override
	InstanceSalt   string
	DeployMode     string
	ImageVariant   string // "full" | "slim" | "native"
	Arch           string // "amd64" | "arm64" (defaults to runtime.GOARCH)
	OfflineMode    bool
	Now            time.Time
}

// UpgradeHop represents a single step in a multi-hop upgrade path.
type UpgradeHop struct {
	From          string       `json:"from"`
	To            string       `json:"to"`
	MigrationRisk string       `json:"migration_risk"`
	Mandatory     bool         `json:"mandatory"`
	ReasonZH      string       `json:"reason_zh,omitempty"`
	ReasonEN      string       `json:"reason_en,omitempty"`
	Release       *ReleaseInfo `json:"release,omitempty"`
}

// UpgradeCommand provides copyable, deploy-mode-specific operator commands.
type UpgradeCommand struct {
	Label       string `json:"label"`
	Command     string `json:"command"`
	Description string `json:"description,omitempty"`
}

// UpgradePlan is the complete deterministic upgrade path, risk assessment, and command plan.
type UpgradePlan struct {
	CurrentVersion  string             `json:"current_version"`
	Channel         string             `json:"channel"`
	TargetVersion   string             `json:"target_version"`
	UpdateAvailable bool               `json:"update_available"`
	CurrentYanked   bool               `json:"current_yanked"`
	YankReason      string             `json:"yank_reason,omitempty"`
	OverallRisk     string             `json:"overall_risk"`
	BackupRequired  bool               `json:"backup_required"`
	Urgency         string             `json:"urgency"` // none | routine | recommended | immediate
	DeployMode      string             `json:"deploy_mode"`
	ImageVariant    string             `json:"image_variant"`
	RolloutBucket   int                `json:"rollout_bucket,omitempty"`
	RolloutDeferred bool               `json:"rollout_deferred,omitempty"`
	Hops            []UpgradeHop       `json:"hops"`
	Advisories      []SecurityAdvisory `json:"advisories,omitempty"`
	Commands        []UpgradeCommand   `json:"commands,omitempty"`
	Warnings        []string           `json:"warnings,omitempty"`
}

// ResolveUpgradePlan computes the target version, multi-hop DAG path, advisories,
// migration risk, and deploy-mode-specific commands for an instance.
func ResolveUpgradePlan(m *Manifest, opts ResolveOptions) (*UpgradePlan, error) {
	if m == nil {
		return nil, ErrInvalidManifest
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	channel := strings.ToLower(strings.TrimSpace(opts.Channel))
	if channel == "" {
		channel = "stable"
	}
	deployMode := strings.ToLower(strings.TrimSpace(opts.DeployMode))
	if deployMode == "" {
		deployMode = "binary"
	}
	variant := strings.ToLower(strings.TrimSpace(opts.ImageVariant))
	if variant == "" {
		variant = "native"
	}
	arch := strings.TrimSpace(opts.Arch)
	if arch == "" {
		arch = runtime.GOARCH
	}

	plan := &UpgradePlan{
		CurrentVersion: strings.TrimSpace(opts.CurrentVersion),
		Channel:        channel,
		OverallRisk:    MigrationRiskSafe,
		Urgency:        UrgencyNone,
		DeployMode:     deployMode,
		ImageVariant:   variant,
		Hops:           []UpgradeHop{},
	}

	// Check if currently running version is yanked.
	if curRel, ok := lookupRelease(m, plan.CurrentVersion); ok && curRel.Yanked {
		plan.CurrentYanked = true
		plan.YankReason = curRel.YankReason
		plan.Urgency = UrgencyImmediate
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("Current version %s has been yanked: %s", plan.CurrentVersion, curRel.YankReason))
	}

	// Determine target version.
	targetVer := strings.TrimSpace(opts.TargetVersion)
	if targetVer == "" {
		ch, ok := m.Channels[channel]
		if !ok {
			return nil, fmt.Errorf("%w: %q", ErrUnknownChannel, channel)
		}
		targetVer = strings.TrimSpace(ch.Latest)
		if ch.Rollout != nil && strings.TrimSpace(ch.Rollout.TargetVersion) != "" {
			promoted := ch.Rollout.PromoteAfter != nil && !now.Before(ch.Rollout.PromoteAfter.UTC())
			bucket := RolloutBucket(opts.InstanceSalt, firstNonEmptyStr(ch.Rollout.BucketSalt, "rel-"+ch.Rollout.TargetVersion))
			plan.RolloutBucket = bucket
			if promoted || InRollout(opts.InstanceSalt, ch.Rollout.TargetVersion, ch.Rollout.BucketSalt, ch.Rollout.Percentage) {
				targetVer = strings.TrimSpace(ch.Rollout.TargetVersion)
			} else if strings.TrimSpace(ch.Rollout.FallbackVersion) != "" {
				targetVer = strings.TrimSpace(ch.Rollout.FallbackVersion)
				plan.RolloutDeferred = true
			} else {
				targetVer = plan.CurrentVersion
				plan.RolloutDeferred = true
			}
		}
		// Skip yanked target if superseded_by is set or fallback exists.
		if rel, ok := lookupRelease(m, targetVer); ok && rel.Yanked {
			if strings.TrimSpace(rel.SupersededBy) != "" {
				targetVer = strings.TrimSpace(rel.SupersededBy)
			} else if ch.Rollout != nil && strings.TrimSpace(ch.Rollout.FallbackVersion) != "" && ch.Rollout.FallbackVersion != targetVer {
				targetVer = strings.TrimSpace(ch.Rollout.FallbackVersion)
			}
		}
		// Respect release-level rollout_percent if no channel rollout policy was set.
		if ch.Rollout == nil {
			if rel, ok := lookupRelease(m, targetVer); ok && rel.RolloutPercent != nil {
				pct := *rel.RolloutPercent
				plan.RolloutBucket = RolloutBucket(opts.InstanceSalt, "rel-"+targetVer)
				if !InRollout(opts.InstanceSalt, targetVer, "", pct) {
					plan.RolloutDeferred = true
					targetVer = plan.CurrentVersion
				}
			}
		}
	} else {
		if _, ok := lookupRelease(m, targetVer); !ok {
			return nil, fmt.Errorf("%w: %q", ErrUnknownVersion, targetVer)
		}
	}

	plan.TargetVersion = targetVer

	// Collect applicable security advisories across releases newer than CurrentVersion (or matching affected_range).
	plan.Advisories = collectApplicableAdvisories(m, plan.CurrentVersion)
	for _, adv := range plan.Advisories {
		if adv.IsImmediateHighOrCritical() {
			plan.Urgency = UrgencyImmediate
		} else if plan.Urgency == UrgencyNone || plan.Urgency == UrgencyRoutine {
			plan.Urgency = UrgencyRecommended
		}
	}

	// Compare current vs target version.
	cmp, err := CompareSemVer(plan.CurrentVersion, targetVer)
	if err != nil {
		// If current version is non-semver (e.g. dev build), still compute if strings differ.
		if plan.CurrentVersion != targetVer && targetVer != "" {
			cmp = -1
		} else {
			cmp = 0
		}
	}
	if cmp < 0 {
		plan.UpdateAvailable = true
		if plan.Urgency == UrgencyNone {
			plan.Urgency = UrgencyRoutine
		}
		hops, err := solveUpgradeHops(m, plan.CurrentVersion, targetVer)
		if err != nil {
			return nil, err
		}
		plan.Hops = hops
		for _, h := range hops {
			plan.OverallRisk = maxMigrationRisk(plan.OverallRisk, h.MigrationRisk)
			if h.MigrationRisk != MigrationRiskSafe {
				plan.BackupRequired = true
			}
		}
	} else if plan.CurrentYanked && targetVer != "" && targetVer != plan.CurrentVersion {
		// Current version is yanked and target is an emergency downgrade/replacement.
		plan.UpdateAvailable = true
		relCopy, _ := lookupRelease(m, targetVer)
		risk := MigrationRiskBackupRecommended
		if relCopy != nil {
			risk = maxMigrationRisk(risk, relCopy.EffectiveMigrationRisk())
		}
		plan.Hops = []UpgradeHop{{
			From:          plan.CurrentVersion,
			To:            targetVer,
			MigrationRisk: risk,
			Mandatory:     true,
			ReasonZH:      "当前版本已撤回，请切换至安全版本。",
			ReasonEN:      "Current version is yanked; switch to safe release.",
			Release:       relCopy,
		}}
		plan.OverallRisk = risk
		plan.BackupRequired = true
	}

	if len(plan.Hops) > 0 {
		nextHop := plan.Hops[0]
		plan.Commands = GenerateUpgradeCommands(deployMode, variant, arch, opts.OfflineMode, nextHop.To, nextHop.Release)
	}

	return plan, nil
}

// solveUpgradeHops resolves multi-hop intermediate milestones using mandatory_hops and min_upgrade_from.
func solveUpgradeHops(m *Manifest, currentVer, targetVer string) ([]UpgradeHop, error) {
	const maxHops = 16
	visited := map[string]bool{normalizeVerKey(currentVer): true}
	var hops []UpgradeHop
	cursor := currentVer

	for step := 0; step < maxHops; step++ {
		if cmp, err := CompareSemVer(cursor, targetVer); err == nil && cmp >= 0 {
			break
		}
		nextVer, reasonZH, reasonEN, mandatory := pickNextHop(m, cursor, targetVer)
		if nextVer == "" {
			nextVer = targetVer
		}
		nextKey := normalizeVerKey(nextVer)
		if visited[nextKey] {
			return nil, fmt.Errorf("%w: stuck at %s -> %s", ErrUpgradeCycle, cursor, nextVer)
		}
		visited[nextKey] = true

		rel, _ := lookupRelease(m, nextVer)
		risk := MigrationRiskSafe
		if rel != nil {
			risk = rel.EffectiveMigrationRisk()
		}
		hops = append(hops, UpgradeHop{
			From:          cursor,
			To:            nextVer,
			MigrationRisk: risk,
			Mandatory:     mandatory || nextVer != targetVer,
			ReasonZH:      reasonZH,
			ReasonEN:      reasonEN,
			Release:       rel,
		})
		cursor = nextVer
		if normalizeVerKey(cursor) == normalizeVerKey(targetVer) {
			break
		}
	}
	return hops, nil
}

func pickNextHop(m *Manifest, fromVer, targetVer string) (nextVer, reasonZH, reasonEN string, mandatory bool) {
	targetRel, ok := lookupRelease(m, targetVer)
	if !ok {
		return targetVer, "", "", false
	}

	// 1. Check explicit mandatory_hops on target release (pick earliest matching hop whose when_below > fromVer).
	var matching []MandatoryHop
	for _, hop := range targetRel.EffectiveMandatoryHops() {
		if cmp, err := CompareSemVer(fromVer, hop.WhenBelow); err == nil && cmp < 0 {
			if cmpTo, err2 := CompareSemVer(fromVer, hop.MustInstall); err2 == nil && cmpTo < 0 {
				matching = append(matching, hop)
			}
		}
	}
	if len(matching) > 0 {
		sort.Slice(matching, func(i, j int) bool {
			c, _ := CompareSemVer(matching[i].MustInstall, matching[j].MustInstall)
			return c < 0
		})
		chosen := matching[0]
		// Recursively check if reaching chosen.MustInstall itself needs an earlier hop!
		if chosen.MustInstall != targetVer {
			subNext, subZH, subEN, subMand := pickNextHop(m, fromVer, chosen.MustInstall)
			if subNext != "" && subNext != chosen.MustInstall {
				return subNext, subZH, subEN, subMand
			}
		}
		return chosen.MustInstall, chosen.ReasonZH, chosen.ReasonEN, true
	}

	// 2. Check min_upgrade_from constraint on target release.
	if minFrom := targetRel.EffectiveMinUpgradeFrom(); minFrom != "" {
		if cmp, err := CompareSemVer(fromVer, minFrom); err == nil && cmp < 0 {
			// Must at least upgrade to minFrom first (recursively resolving any earlier hops).
			subNext, subZH, subEN, subMand := pickNextHop(m, fromVer, minFrom)
			if subNext != "" && subNext != minFrom {
				return subNext, subZH, subEN, subMand
			}
			return minFrom,
				fmt.Sprintf("目标版本 %s 要求最低从 %s 升级，需先升级至 %s。", targetVer, minFrom, minFrom),
				fmt.Sprintf("Target %s requires min_upgrade_from %s; install %s first.", targetVer, minFrom, minFrom),
				true
		}
	}

	return targetVer, "", "", false
}

// GenerateUpgradeCommands builds actionable, copyable upgrade instructions tailored to the deploy mode.
func GenerateUpgradeCommands(deployMode, imageVariant, arch string, offlineMode bool, targetVersion string, rel *ReleaseInfo) []UpgradeCommand {
	if targetVersion == "" {
		return nil
	}
	if arch == "" {
		arch = runtime.GOARCH
	}
	variant := strings.ToLower(strings.TrimSpace(imageVariant))
	if variant != "slim" {
		variant = "full"
	}

	if offlineMode {
		return []UpgradeCommand{
			{
				Label:       "Import Signed Offline Bundle (.fdbpkg)",
				Command:     fmt.Sprintf("fdbase update import fdbase_%s_offline_linux_%s.fdbpkg", targetVersion, arch),
				Description: "Verify Ed25519 signature + SHA-256 and stage offline release with zero outbound network traffic.",
			},
		}
	}

	switch strings.ToLower(strings.TrimSpace(deployMode)) {
	case "docker":
		imageRef := fmt.Sprintf("ghcr.io/realchendahuang/fdbase:%s", targetVersion)
		if variant == "slim" {
			imageRef = fmt.Sprintf("ghcr.io/realchendahuang/fdbase:%s-slim", targetVersion)
		}
		if rel != nil && rel.Artifacts != nil && rel.Artifacts.Docker != nil {
			if art, ok := rel.Artifacts.Docker[variant]; ok && strings.TrimSpace(art.Ref) != "" {
				imageRef = strings.TrimSpace(art.Ref)
				if strings.TrimSpace(art.Digest) != "" {
					imageRef = imageRef + "@" + strings.TrimSpace(art.Digest)
				}
			}
		}
		return []UpgradeCommand{
			{
				Label:       "Atomic Host Upgrade (Recommended)",
				Command:     fmt.Sprintf("./deploy/compose/upgrade-docker.sh --version %s", targetVersion),
				Description: "Runs PG17 pg_dump backup, verifies digest, executes --migrate-only, updates compose, and auto-rolls back on failure.",
			},
			{
				Label:       "Verify & Pull Immutable Image",
				Command:     fmt.Sprintf("docker pull %s", imageRef),
				Description: fmt.Sprintf("Matches current %s image variant without touching docker.sock.", variant),
			},
		}
	case "1panel":
		return []UpgradeCommand{
			{
				Label:       "1Panel App Store Upgrade",
				Command:     fmt.Sprintf("fdbase backup create --require-full-dump --label pre-upgrade-%s", targetVersion),
				Description: "Create a verified PG17 backup first, then click Upgrade to v" + targetVersion + " inside 1Panel App Store.",
			},
		}
	case "casaos":
		return []UpgradeCommand{
			{
				Label:       "CasaOS App Store Upgrade",
				Command:     fmt.Sprintf("fdbase backup create --require-full-dump --label pre-upgrade-%s", targetVersion),
				Description: "Create a verified PG17 backup first, then update FDBase to v" + targetVersion + " from CasaOS Dashboard.",
			},
		}
	case "kubernetes", "helm":
		chartRef := "oci://ghcr.io/realchendahuang/charts/fdbase"
		if rel != nil && rel.Artifacts != nil && rel.Artifacts.Helm != nil && strings.TrimSpace(rel.Artifacts.Helm.ChartRef) != "" {
			chartRef = strings.TrimSpace(rel.Artifacts.Helm.ChartRef)
		}
		return []UpgradeCommand{
			{
				Label:       "Helm Atomic Upgrade (with Pre-Upgrade Migration Hook)",
				Command:     fmt.Sprintf("helm upgrade fdbase %s --version %s --namespace fdbase --atomic --wait --reuse-values", chartRef, targetVersion),
				Description: "Executes pre-upgrade PG17 migration Job before rolling pods and rolls back automatically on failure.",
			},
		}
	case "systemd":
		return []UpgradeCommand{
			{
				Label:       "Systemd A/B Atomic Upgrade",
				Command:     fmt.Sprintf("sudo /opt/fdbase/current/install.sh upgrade --version %s", targetVersion),
				Description: "Performs disk preflight, PG17 pg_dump, --migrate-only, atomic rename(2) symlink flip, and 60s readyz watchdog.",
			},
		}
	case "oem":
		return []UpgradeCommand{
			{
				Label:       "OEM 1-Click Socket Upgrade (Web UI or CLI)",
				Command:     fmt.Sprintf("sudo /opt/fdbase/current/install.sh upgrade --version %s", targetVersion),
				Description: "Use the Web OS 1-Click Upgrade button (via privileged fdbase-updater.socket) or run the host command directly.",
			},
		}
	default:
		tarName := fmt.Sprintf("fdbase_%s_linux_%s.tar.gz", targetVersion, arch)
		if rel != nil && rel.Artifacts != nil && rel.Artifacts.LinuxTarball != nil {
			if art, ok := rel.Artifacts.LinuxTarball[arch]; ok && strings.TrimSpace(art.Filename) != "" {
				tarName = strings.TrimSpace(art.Filename)
			}
		}
		return []UpgradeCommand{
			{
				Label:       "Pre-Upgrade Backup",
				Command:     fmt.Sprintf("fdbase backup create --require-full-dump --label pre-upgrade-%s", targetVersion),
				Description: "Create a verified PG17 pg_dump snapshot before replacing the binary.",
			},
			{
				Label:       "Download & Verify Release Archive",
				Command:     fmt.Sprintf("curl -fsSLO https://fdbase.com/releases/v%s/%s && fdbased --migrate-only", targetVersion, tarName),
				Description: "Extract verified release archive, run --migrate-only against Direct DSN, and restart fdbased.",
			},
		}
	}
}

func collectApplicableAdvisories(m *Manifest, currentVer string) []SecurityAdvisory {
	if m == nil || len(m.Releases) == 0 {
		return nil
	}
	seen := make(map[string]bool)
	var out []SecurityAdvisory
	for ver, rel := range m.Releases {
		if rel.Yanked {
			continue
		}
		for _, adv := range rel.SecurityAdvisories {
			key := firstNonEmptyStr(adv.ID, adv.CVE, ver+":"+adv.SummaryEN)
			if seen[key] {
				continue
			}
			applies := false
			if strings.TrimSpace(adv.AffectedRange) != "" {
				applies = MatchRange(currentVer, adv.AffectedRange)
			} else if cmp, err := CompareSemVer(currentVer, ver); err == nil && cmp < 0 {
				applies = true
			}
			if applies {
				seen[key] = true
				out = append(out, adv)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if severityRank(out[i].Severity) != severityRank(out[j].Severity) {
			return severityRank(out[i].Severity) > severityRank(out[j].Severity)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func severityRank(s string) int {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case SeverityCritical:
		return 4
	case SeverityHigh:
		return 3
	case SeverityMedium:
		return 2
	case SeverityLow:
		return 1
	default:
		return 0
	}
}

func maxMigrationRisk(a, b string) string {
	rank := func(r string) int {
		switch strings.ToLower(strings.TrimSpace(r)) {
		case MigrationRiskBreaking:
			return 3
		case MigrationRiskBackupRecommended:
			return 2
		default:
			return 1
		}
	}
	if rank(b) > rank(a) {
		return b
	}
	if a == "" {
		return MigrationRiskSafe
	}
	return a
}

func lookupRelease(m *Manifest, ver string) (*ReleaseInfo, bool) {
	if m == nil || m.Releases == nil {
		return nil, false
	}
	ver = strings.TrimSpace(ver)
	if r, ok := m.Releases[ver]; ok {
		cp := r
		if cp.Version == "" {
			cp.Version = ver
		}
		return &cp, true
	}
	trimmed := strings.TrimPrefix(ver, "v")
	if r, ok := m.Releases[trimmed]; ok {
		cp := r
		if cp.Version == "" {
			cp.Version = trimmed
		}
		return &cp, true
	}
	return nil, false
}

func normalizeVerKey(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
