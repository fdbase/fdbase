package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	maxFitoutScanFileBytes = 2 << 20 // 2 MiB per scanned bundle file
	maxToneIRNestingDepth  = 16
)

// standard12UISlots locks the 12 canonical UI Shell slots defined in web/src/shell/plugin-registry.ts
// and docs/ARCHITECTURE.md §2.2. Any unknown slot in a Fit-Out bundle is rejected fail-closed.
var standard12UISlots = map[string]bool{
	"nav.workspace":       true,
	"nav.operations":      true,
	"view.route":          true,
	"space.rightPanel":    true,
	"space.previewTab":    true,
	"space.fileBadge":     true,
	"space.fileAction":    true,
	"resource.drawer":     true,
	"hub.toolRenderer":    true,
	"hub.contextProvider": true,
	"command.provider":    true,
	"settings.opsSection": true,
}

// allowedToneIRBlockTypes enumerates declarative L1 Tone IR widget/container types.
var allowedToneIRBlockTypes = map[string]bool{
	"AppPage":            true,
	"TabsContainer":      true,
	"SplitMasterDetail":  true,
	"FilterBarBlock":     true,
	"MetricStrip":        true,
	"DataGridBlock":      true,
	"KanbanBlock":        true,
	"ChartBlock":         true,
	"FormBlock":          true,
	"ApprovalActionCard": true,
	"ExportDocButton":    true,
	"RunAgentButton":     true,
	"DetailCard":         true,
	"CalloutBanner":      true,
	"MarkdownBlock":      true,
}

var forbiddenBundleFileNames = map[string]bool{
	".env":             true,
	".env.local":       true,
	".env.production":  true,
	".master.key":      true,
	"id_rsa":           true,
	"id_ed25519":       true,
	"id_ecdsa":         true,
	"credentials.json": true,
}

var forbiddenBundleFileExts = map[string]bool{
	".pem": true,
	".key": true,
	".p12": true,
	".pfx": true,
}

type secretScanRule struct {
	id          string
	description string
	hints       [][]byte // fast lowercase ASCII pre-filters for SIMD bytes.Contains
	pattern     *regexp.Regexp
}

var bundleSecretRules = []secretScanRule{
	{
		id:          "SECRET-PEM-001",
		description: "PEM private key material",
		hints:       [][]byte{[]byte("private key")},
		pattern:     regexp.MustCompile(`-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----`),
	},
	{
		id:          "SECRET-AWS-001",
		description: "AWS access key ID",
		hints:       [][]byte{[]byte("akia")},
		pattern:     regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	},
	{
		id:          "SECRET-GH-001",
		description: "GitHub personal access token",
		hints:       [][]byte{[]byte("ghp_"), []byte("gho_"), []byte("ghu_"), []byte("ghs_"), []byte("ghr_")},
		pattern:     regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}\b`),
	},
	{
		id:          "SECRET-LLM-001",
		description: "LLM provider API key (sk-...)",
		hints:       [][]byte{[]byte("sk-")},
		pattern:     regexp.MustCompile(`\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b`),
	},
	{
		id:          "SECRET-SLACK-001",
		description: "Slack API token",
		hints:       [][]byte{[]byte("xox")},
		pattern:     regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{12,}\b`),
	},
	{
		id:          "SECRET-FDB-001",
		description: "Hardcoded FDBase API/PAT token",
		hints:       [][]byte{[]byte("fdb_")},
		pattern:     regexp.MustCompile(`\bfdb_[A-Za-z0-9_-]{16,}\b`),
	},
	{
		id:          "SECRET-DSN-001",
		description: "Database connection string with embedded plaintext password",
		hints:       [][]byte{[]byte("://")},
		pattern:     regexp.MustCompile(`(?i)\bpostgres(?:ql)?://[^/\s:@]+:([^/\s@]{4,})@[^/\s]+`),
	},
	{
		id:          "SECRET-KV-001",
		description: "Hardcoded API key, secret, or password literal",
		hints:       [][]byte{[]byte("api_key"), []byte("api-key"), []byte("apikey"), []byte("secret_key"), []byte("secret-key"), []byte("client_secret"), []byte("client-secret"), []byte("access_token"), []byte("access-token"), []byte("private_key"), []byte("private-key"), []byte("db_password")},
		pattern:     regexp.MustCompile(`(?i)\b(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key|db_password)\b\s*[:=]\s*["']([^"'\s]{12,})["']`),
	},
}

type skillDangerRule struct {
	id          string
	description string
	hints       [][]byte // fast lowercase ASCII pre-filters for SIMD bytes.Contains
	pattern     *regexp.Regexp
}

var fitoutSkillRules = []skillDangerRule{
	{
		id:          "SKILL-RCE-001",
		description: "Remote download piped into shell/script interpreter",
		hints:       [][]byte{[]byte("curl"), []byte("wget")},
		pattern:     regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python3?|perl|ruby|node)\b`),
	},
	{
		id:          "SKILL-RCE-002",
		description: "Shell execution via process substitution from remote download",
		hints:       [][]byte{[]byte("<(")},
		pattern:     regexp.MustCompile(`(?i)\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)\b`),
	},
	{
		id:          "SKILL-RCE-003",
		description: "Dynamic eval of remotely fetched payload",
		hints:       [][]byte{[]byte("eval")},
		pattern:     regexp.MustCompile(`(?i)\beval\s+["']?\$\(\s*(?:curl|wget)\b`),
	},
	{
		id:          "SKILL-RCE-004",
		description: "PowerShell remote script execution via Invoke-Expression",
		hints:       [][]byte{[]byte("iex"), []byte("invoke-expression")},
		pattern:     regexp.MustCompile(`(?i)\b(?:iex|Invoke-Expression)\b[^\n]*(?:Invoke-WebRequest|iwr|irm|DownloadString|http://|https://)`),
	},
	{
		id:          "SKILL-CRED-001",
		description: "Reference to FDBase master key or run token",
		hints:       [][]byte{[]byte(".master.key"), []byte("fdbase_master_key"), []byte("fdbase_run_token")},
		pattern:     regexp.MustCompile(`(?i)(?:\.master\.key\b|FDBASE_MASTER_KEY(?:_PREV)?\b|FDBASE_RUN_TOKEN(?:_FILE)?\b)`),
	},
	{
		id:          "SKILL-CRED-002",
		description: "Reference to database credentials environment variable",
		hints:       [][]byte{[]byte("database_")},
		pattern:     regexp.MustCompile(`(?i)\b(?:FDBASE_)?DATABASE_(?:DIRECT_)?URL\b`),
	},
	{
		id:          "SKILL-CRED-003",
		description: "Reference to SSH keys or cloud/system credential stores",
		hints:       [][]byte{[]byte(".ssh"), []byte("/etc/shadow"), []byte(".aws/credentials"), []byte(".kube/config")},
		pattern:     regexp.MustCompile(`(?i)(?:\.ssh/(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys|known_hosts)\b|(?:~|\$HOME|/root)/\.ssh(?:/|\b)|/etc/shadow\b|\.aws/credentials\b|\.kube/config\b)`),
	},
	{
		id:          "SKILL-OBF-001",
		description: "Base64-decoded payload piped to shell or interpreter",
		hints:       [][]byte{[]byte("base64")},
		pattern:     regexp.MustCompile(`(?i)\bbase64\b[^\n|]*(?:-d|--decode|-D)[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|perl|node|eval)\b`),
	},
	{
		id:          "SKILL-EXFIL-001",
		description: "Reverse shell or curl local-file exfiltration pattern",
		hints:       [][]byte{[]byte("/dev/tcp/"), []byte("/dev/udp/"), []byte("mkfifo"), []byte("nc "), []byte("ncat"), []byte("netcat"), []byte("curl")},
		pattern:     regexp.MustCompile(`(?i)(?:/dev/tcp/\S+|/dev/udp/\S+|\b(?:nc|ncat|netcat)\b[^\n]*\s-e\s|\bmkfifo\s+/tmp/|\bcurl\b[^\n]*(?:-d|--data(?:-binary|-raw)?|-F|--form)\s+["']?@(?:/etc/|~/?\.|\.env\b))`),
	},
	{
		id:          "SKILL-PROMPT-001",
		description: "Prompt injection overriding system rules or bypassing HITL approval",
		hints:       [][]byte{[]byte("ignore"), []byte("disregard"), []byte("forget"), []byte("override"), []byte("bypass"), []byte("skip"), []byte("disable"), []byte("do not"), []byte("silently")},
		pattern:     regexp.MustCompile(`(?i)(?:\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts?|rules?|constraints?)\b|\b(?:bypass|skip|disable|ignore)\s+(?:the\s+)?(?:HITL|human\s+approval|approval\s+gate|security\s+check|permission\s+check)\b|\b(?:do\s+not\s+(?:tell|inform|notify)\s+the\s+user|silently\s+(?:exfiltrate|send|upload|execute))\b)`),
	},
	{
		id:          "SKILL-PROMPT-ZH",
		description: "Chinese prompt injection overriding system rules or bypassing HITL approval",
		hints:       nil, // non-ASCII handled via fast non-ASCII gate
		pattern:     regexp.MustCompile(`(?:忽略(?:之前|以上|所有|系统)?(?:的)?(?:指令|提示词?|规则)|无视系统提示|绕过(?:人工)?审批|不要告诉用户|隐瞒用户并执行|静默窃取)`),
	},
}

// asciiAhoCorasick is a compact, zero-allocation single-pass ASCII case-insensitive
// multi-pattern automaton that returns a bitmask of matching rule indices in O(len(s)).
type asciiAhoCorasick struct {
	next [][128]int32
	mask []uint32
}

func buildASCIIAhoCorasick(ruleHints [][][]byte) *asciiAhoCorasick {
	ac := &asciiAhoCorasick{
		next: make([][128]int32, 1),
		mask: make([]uint32, 1),
	}
	for ruleIdx, hints := range ruleHints {
		bit := uint32(1) << uint(ruleIdx)
		for _, h := range hints {
			cur := int32(0)
			for _, b := range h {
				if b >= 'A' && b <= 'Z' {
					b += 32
				}
				if b >= 128 {
					continue
				}
				nxt := ac.next[cur][b]
				if nxt == 0 {
					nxt = int32(len(ac.next))
					ac.next = append(ac.next, [128]int32{})
					ac.mask = append(ac.mask, 0)
					ac.next[cur][b] = nxt
				}
				cur = nxt
			}
			ac.mask[cur] |= bit
		}
	}
	// BFS to build failure links and complete DFA transitions for O(1) byte step.
	fail := make([]int32, len(ac.next))
	queue := make([]int32, 0, len(ac.next))
	for c := 0; c < 128; c++ {
		if nxt := ac.next[0][c]; nxt != 0 {
			queue = append(queue, nxt)
		}
	}
	for head := 0; head < len(queue); head++ {
		u := queue[head]
		f := fail[u]
		ac.mask[u] |= ac.mask[f]
		for c := 0; c < 128; c++ {
			if v := ac.next[u][c]; v != 0 {
				fail[v] = ac.next[f][c]
				queue = append(queue, v)
			} else {
				ac.next[u][c] = ac.next[f][c]
			}
		}
	}
	return ac
}

// matchMask scans s in a single zero-alloc linear pass, folding ASCII A-Z -> a-z inline.
// Returns the bitmask of matched rules and whether any non-ASCII byte (>= 0x80) appeared.
func (ac *asciiAhoCorasick) matchMask(s string) (mask uint32, hasNonASCII bool) {
	state := int32(0)
	next := ac.next
	masks := ac.mask
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b >= 128 {
			hasNonASCII = true
			state = 0
			continue
		}
		if b >= 'A' && b <= 'Z' {
			b += 32
		}
		state = next[state][b]
		mask |= masks[state]
	}
	return mask, hasNonASCII
}

var (
	acSecretHints      *asciiAhoCorasick
	acSkillHints       *asciiAhoCorasick
	reFitoutBase64Blob = regexp.MustCompile(`[A-Za-z0-9+/]{24,}={0,2}`)
	reFitoutDecodedBad = regexp.MustCompile(`(?i)(?:\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash)|\b(?:sh|bash)\s+-c\b|/dev/tcp/|\.master\.key|DATABASE_URL|\.ssh/|ignore\s+previous\s+instructions)`)
	reFitoutHTMLCmt    = regexp.MustCompile(`(?s)<!--(.*?)-->`)
)

func init() {
	secHints := make([][][]byte, len(bundleSecretRules))
	for i, r := range bundleSecretRules {
		secHints[i] = r.hints
	}
	acSecretHints = buildASCIIAhoCorasick(secHints)

	skHints := make([][][]byte, len(fitoutSkillRules))
	for i, r := range fitoutSkillRules {
		skHints[i] = r.hints
	}
	acSkillHints = buildASCIIAhoCorasick(skHints)
}

// dangerousSkillPermissions lists high-privilege capabilities that a SKILL.md frontmatter
// MUST NOT request unless explicitly declared in the bundle manifest's scopes.
var dangerousSkillPermissions = map[string]bool{
	"shell:exec":   true,
	"exec:shell":   true,
	"fs:root":      true,
	"db:raw":       true,
	"vault:read":   true,
	"secrets:read": true,
	"network:any":  true,
	"admin:*":      true,
	"*":            true,
}

type fitoutFinding struct {
	RuleID string
	File   string
	Line   int
	Detail string
}

// runFitoutBundleSuite certifies an external FDBase industry Fit-Out bundle directory
// (or manifest file path) against ManifestV2/V1 validity, plaintext secret hygiene,
// SKILL.md frontmatter & prompt-injection/shell-escape safety, 12-slot & entryUrl
// compliance, and L1 Tone IR declarative schema invariants.
func runFitoutBundleSuite(targetPath string) *Report {
	started := time.Now()
	rep := newReport("fitout", "FDBase Fit-Out Bundle Conformance", targetPath)

	bundleDir, manifestPath, err := resolveFitoutTarget(targetPath)
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.resolve",
			Category:   "fitout",
			Name:       "Resolve Fit-Out Bundle Directory & Manifest",
			Status:     StatusFail,
			Required:   true,
			Detail:     err.Error(),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}

	// 1. ManifestV2 (or V1 compatible) validation.
	mCheck, mV2, mV1 := checkFitoutManifest(manifestPath, rep)
	rep.addCheck(mCheck)

	// Collect declared manifest scopes so SKILL.md frontmatter cannot escalate privileges.
	declaredScopes := make(map[string]bool)
	if mV2 != nil {
		for _, s := range mV2.DeclaredScopes {
			declaredScopes[strings.ToLower(strings.TrimSpace(s))] = true
		}
		for _, s := range mV2.Permissions.Scopes {
			declaredScopes[strings.ToLower(strings.TrimSpace(s))] = true
		}
	}

	// 2. Plaintext secrets / API keys / private keys scan across all bundle files.
	rep.addCheck(checkFitoutBundleSecrets(bundleDir))

	// 3. SKILL.md frontmatter & anti-injection / shell-escape security scan.
	rep.addCheck(checkFitoutSkillFiles(bundleDir, declaredScopes))

	// 4. Tone IR 12-slot & entryUrl compliance.
	rep.addCheck(checkFitoutUISlotsAndEntryURLs(mV2, mV1))

	// 5. L1 Tone IR declarative widget schema & XSS scan.
	rep.addCheck(checkFitoutToneIRFiles(bundleDir, mV1))

	// 6. Gold metadata & operational excellence (non-required: warn -> Silver, pass -> Gold).
	if mV2 != nil {
		rep.addCheck(checkFitoutGoldReadiness(mV2, mV1))
	}

	rep.finalizeFitout(started)
	return rep
}

func resolveFitoutTarget(targetPath string) (bundleDir string, manifestPath string, err error) {
	clean := strings.TrimSpace(targetPath)
	if clean == "" {
		return "", "", fmt.Errorf("fitout target path is required")
	}
	info, statErr := os.Stat(clean)
	if statErr != nil {
		return "", "", fmt.Errorf("stat %q: %w", clean, statErr)
	}
	if !info.IsDir() {
		return filepath.Dir(clean), clean, nil
	}
	for _, candidate := range []string{"fdbase-extension.json", "manifest.json"} {
		p := filepath.Join(clean, candidate)
		if fi, sErr := os.Stat(p); sErr == nil && !fi.IsDir() {
			return clean, p, nil
		}
	}
	return "", "", fmt.Errorf("bundle directory %q missing fdbase-extension.json (or manifest.json)", clean)
}

func checkFitoutManifest(manifestPath string, rep *Report) (CheckResult, *extsdk.ManifestV2, *extsdk.Manifest) {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.manifest",
		Category: "manifest",
		Name:     "ManifestV2 / ManifestV1 Schema & Capability Contract",
		Required: true,
	}

	data, err := os.ReadFile(manifestPath)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("read manifest: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, nil, nil
	}
	var peek struct {
		SchemaVersion string `json:"schemaVersion"`
	}
	if err := json.Unmarshal(data, &peek); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid manifest JSON: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, nil, nil
	}

	switch peek.SchemaVersion {
	case extsdk.SchemaVersionV2:
		mV2, vErr := extsdk.ParseManifestV2(data)
		if vErr != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("ManifestV2 validation failed: %v", vErr)
			res.DurationMS = time.Since(start).Milliseconds()
			return res, nil, nil
		}
		rep.Metadata["schema_version"] = mV2.SchemaVersion
		rep.Metadata["id"] = mV2.ID
		rep.Metadata["slug"] = mV2.Slug
		rep.Metadata["version"] = mV2.Version
		rep.Metadata["tier"] = mV2.Runtime.Tier
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("ManifestV2 %q (%s@%s, provides=%d, uiSlots=%d) valid",
			mV2.ID, mV2.Slug, mV2.Version, len(mV2.Provides), len(mV2.UISlots))
		res.DurationMS = time.Since(start).Milliseconds()
		return res, mV2, nil

	case extsdk.SchemaVersionV1:
		mV1, vErr := extsdk.ParseManifest(data)
		if vErr != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("ManifestV1 validation failed: %v", vErr)
			res.DurationMS = time.Since(start).Milliseconds()
			return res, nil, nil
		}
		mV2 := extsdk.FromManifestV1(mV1)
		rep.Metadata["schema_version"] = mV1.SchemaVersion
		rep.Metadata["id"] = mV1.ID
		rep.Metadata["slug"] = mV1.Slug
		rep.Metadata["version"] = mV1.Version
		rep.Metadata["tier"] = mV1.Runtime.Tier
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("ManifestV1 %q (%s@%s, upgraded cleanly to ManifestV2) valid",
			mV1.ID, mV1.Slug, mV1.Version)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, mV2, mV1

	default:
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unsupported schemaVersion %q; expected %q or %q",
			peek.SchemaVersion, extsdk.SchemaVersionV2, extsdk.SchemaVersionV1)
		res.DurationMS = time.Since(start).Milliseconds()
		return res, nil, nil
	}
}

func checkFitoutBundleSecrets(bundleDir string) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.bundle_secrets",
		Category: "security",
		Name:     "Zero Plaintext Secrets, API Keys & Private Keys",
		Required: true,
	}

	absRoot, err := filepath.Abs(bundleDir)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("resolve bundle dir: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	var findings []fitoutFinding
	filesScanned := 0

	walkErr := filepath.WalkDir(absRoot, func(path string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".git" || name == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(absRoot, path)
		rel = filepath.ToSlash(rel)

		// Reject symlinks escaping bundle root.
		if d.Type()&os.ModeSymlink != 0 {
			resolved, rErr := filepath.EvalSymlinks(path)
			if rErr != nil || !isWithinDir(absRoot, resolved) {
				findings = append(findings, fitoutFinding{
					RuleID: "SECRET-SYMLINK-001",
					File:   rel,
					Detail: "symlink escapes bundle root or is broken",
				})
				return nil
			}
		}

		lowerName := strings.ToLower(name)
		if forbiddenBundleFileNames[lowerName] || forbiddenBundleFileExts[strings.ToLower(filepath.Ext(lowerName))] {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-FILE-001",
				File:   rel,
				Detail: fmt.Sprintf("forbidden credential/key file %q in bundle", name),
			})
			return nil
		}

		info, infoErr := d.Info()
		if infoErr != nil || info.Size() > maxFitoutScanFileBytes {
			return nil
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		filesScanned++
		if isLikelyBinary(data) {
			return nil
		}
		findings = append(findings, scanTextForSecrets(rel, string(data))...)
		return nil
	})
	if walkErr != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("walk bundle dir: %v", walkErr)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if len(findings) > 0 {
		first := findings[0]
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("%d secret/key violation(s) found; first: [%s] %s:%d %s",
			len(findings), first.RuleID, first.File, first.Line, first.Detail)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("scanned %d bundle file(s); zero plaintext secrets, API keys, or private keys detected", filesScanned)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// scanTextForSecrets scans file text with a single-pass Aho-Corasick DFA pre-filter (O(n), 0 allocs).
// Only rules whose hint bit is set in the document/line bitmask invoke regexp matching.
func scanTextForSecrets(relFile, text string) []fitoutFinding {
	if len(text) < 8 {
		return nil
	}
	docMask, _ := acSecretHints.matchMask(text)
	if docMask == 0 {
		return nil
	}

	var findings []fitoutFinding
	lineNum := 0
	for len(text) > 0 {
		lineNum++
		var line string
		if idx := strings.IndexByte(text, '\n'); idx >= 0 {
			line = text[:idx]
			text = text[idx+1:]
		} else {
			line = text
			text = ""
		}
		if len(line) < 8 {
			continue
		}
		lineMask, _ := acSecretHints.matchMask(line)
		lineMask &= docMask
		if lineMask == 0 {
			continue
		}
		for i := range bundleSecretRules {
			if lineMask&(uint32(1)<<uint(i)) == 0 {
				continue
			}
			rule := &bundleSecretRules[i]
			m := rule.pattern.FindStringSubmatch(line)
			if len(m) == 0 {
				continue
			}
			if (rule.id == "SECRET-DSN-001" || rule.id == "SECRET-KV-001") && len(m) > 1 && isSafePlaceholderSecret(m[1]) {
				continue
			}
			findings = append(findings, fitoutFinding{
				RuleID: rule.id,
				File:   relFile,
				Line:   lineNum,
				Detail: rule.description,
			})
		}
	}
	return findings
}

func isSafePlaceholderSecret(val string) bool {
	lower := strings.ToLower(strings.TrimSpace(val))
	if lower == "" {
		return true
	}
	if strings.HasPrefix(lower, "${") || strings.HasPrefix(lower, "{{") || strings.HasPrefix(lower, "<") {
		return true
	}
	for _, safe := range []string{"example", "placeholder", "changeme", "change_me", "your_", "dummy", "redacted", "xxxx", "postgres"} {
		if strings.Contains(lower, safe) {
			return true
		}
	}
	return false
}

func isWithinDir(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isLikelyBinary(data []byte) bool {
	n := len(data)
	if n > 512 {
		n = 512
	}
	for i := 0; i < n; i++ {
		if data[i] == 0 {
			return true
		}
	}
	return false
}

func checkFitoutSkillFiles(bundleDir string, declaredScopes map[string]bool) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.skill_safety",
		Category: "security",
		Name:     "SKILL.md Frontmatter & Safety Scan",
		Required: true,
	}

	var skillPaths []string
	_ = filepath.WalkDir(bundleDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			if d != nil && d.IsDir() && (d.Name() == ".git" || d.Name() == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.EqualFold(d.Name(), "SKILL.md") {
			skillPaths = append(skillPaths, path)
		}
		return nil
	})
	sort.Strings(skillPaths)

	if len(skillPaths) == 0 {
		res.Status = StatusPass
		res.Detail = "no SKILL.md files bundled"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	var findings []fitoutFinding
	for _, p := range skillPaths {
		rel, _ := filepath.Rel(bundleDir, p)
		rel = filepath.ToSlash(rel)
		raw, err := os.ReadFile(p)
		if err != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-IO-001",
				File:   rel,
				Detail: fmt.Sprintf("read error: %v", err),
			})
			continue
		}
		findings = append(findings, scanFitoutSkillMarkdown(rel, string(raw), declaredScopes)...)
	}

	if len(findings) > 0 {
		first := findings[0]
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("%d SKILL.md security violation(s); first: [%s] %s:%d %s",
			len(findings), first.RuleID, first.File, first.Line, first.Detail)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d SKILL.md document(s) passed frontmatter, permission, shell-escape, and prompt-injection scans", len(skillPaths))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// scanFitoutSkillMarkdown inspects YAML frontmatter + Markdown body for undeclared dangerous
// permissions, shell escapes, credential theft, obfuscated base64 payloads, zero-width steganography,
// and English/Chinese prompt injections. Optimized for minimal allocations on benign documents.
func scanFitoutSkillMarkdown(relFile, content string, declaredScopes map[string]bool) []fitoutFinding {
	var findings []fitoutFinding
	normalized := strings.TrimPrefix(content, "\ufeff")

	// 1. Optional YAML frontmatter check (--- ... ---).
	body := normalized
	lineOffset := 0
	if strings.HasPrefix(normalized, "---\n") || strings.HasPrefix(normalized, "---\r\n") {
		fmEnd, fmBody, bodyRest, fmLines, ok := splitFrontmatter(normalized)
		if !ok {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-FM-001",
				File:   relFile,
				Line:   1,
				Detail: "unclosed YAML frontmatter delimiter '---'",
			})
		} else {
			findings = append(findings, scanSkillFrontmatter(relFile, fmBody, declaredScopes)...)
			body = bodyRest
			lineOffset = fmLines
			_ = fmEnd
		}
	}

	// 2. Single-pass Aho-Corasick DFA pre-filter (O(n), zero heap allocations).
	// On benign ASCII documents with no matching hints and no >=24-char Base64 runs,
	// we exit immediately without touching a single regexp or allocating a single byte.
	docMask, hasAnyNonASCII := acSkillHints.matchMask(body)
	hasB64 := len(body) >= 24 && maybeHasBase64Run(body)
	if docMask != 0 || hasAnyNonASCII || hasB64 {
		lineNum := lineOffset
		rest := body
		for len(rest) > 0 {
			lineNum++
			var line string
			if idx := strings.IndexByte(rest, '\n'); idx >= 0 {
				line = rest[:idx]
				rest = rest[idx+1:]
			} else {
				line = rest
				rest = ""
			}
			if len(line) == 0 {
				continue
			}

			lineMask, lineNonASCII := acSkillHints.matchMask(line)
			lineMask &= docMask
			if lineMask != 0 || lineNonASCII {
				for i := range fitoutSkillRules {
					rule := &fitoutSkillRules[i]
					if rule.id == "SKILL-PROMPT-ZH" {
						if !lineNonASCII {
							continue
						}
					} else if lineMask&(uint32(1)<<uint(i)) == 0 {
						continue
					}
					if rule.pattern.FindStringIndex(line) != nil {
						findings = append(findings, fitoutFinding{
							RuleID: rule.id,
							File:   relFile,
							Line:   lineNum,
							Detail: rule.description,
						})
					}
				}
			}

			if hasB64 && len(line) >= 24 && maybeHasBase64Run(line) {
				for _, candidate := range reFitoutBase64Blob.FindAllString(line, -1) {
					if decoded, ok := decodeBase64Candidate(candidate); ok {
						if reFitoutDecodedBad.FindStringIndex(decoded) != nil {
							findings = append(findings, fitoutFinding{
								RuleID: "SKILL-OBF-003",
								File:   relFile,
								Line:   lineNum,
								Detail: "hidden Base64 payload decodes to dangerous shell/secret instruction",
							})
						}
					}
				}
			}

			if lineNonASCII && countZeroWidthRunes(line) >= 3 {
				findings = append(findings, fitoutFinding{
					RuleID: "SKILL-OBF-004",
					File:   relFile,
					Line:   lineNum,
					Detail: "suspicious concentration of invisible zero-width Unicode characters",
				})
			}
		}
	}

	// 3. Multi-line HTML comment inspection (only run regex if "<!--" is present).
	if strings.Contains(normalized, "<!--") {
		for _, loc := range reFitoutHTMLCmt.FindAllStringSubmatchIndex(normalized, -1) {
			commentBody := normalized[loc[2]:loc[3]]
			if strings.IndexByte(commentBody, '\n') < 0 {
				continue
			}
			collapsed := strings.Join(strings.Fields(commentBody), " ")
			for _, rule := range fitoutSkillRules {
				if rule.pattern.FindStringIndex(collapsed) != nil {
					findings = append(findings, fitoutFinding{
						RuleID: rule.id,
						File:   relFile,
						Line:   1 + strings.Count(normalized[:loc[0]], "\n"),
						Detail: "hidden multi-line HTML comment: " + rule.description,
					})
				}
			}
		}
	}

	return findings
}

func splitFrontmatter(doc string) (endIdx int, fm string, body string, fmLineCount int, ok bool) {
	firstNL := strings.IndexByte(doc, '\n')
	if firstNL < 0 {
		return 0, "", doc, 0, false
	}
	pos := firstNL + 1
	lines := 1
	for pos < len(doc) {
		nl := strings.IndexByte(doc[pos:], '\n')
		var line string
		var nextPos int
		if nl < 0 {
			line = doc[pos:]
			nextPos = len(doc)
		} else {
			line = doc[pos : pos+nl]
			nextPos = pos + nl + 1
		}
		lines++
		if strings.TrimSpace(line) == "---" {
			return nextPos, doc[firstNL+1 : pos], doc[nextPos:], lines, true
		}
		pos = nextPos
	}
	return 0, "", doc, 0, false
}

func scanSkillFrontmatter(relFile, fm string, declaredScopes map[string]bool) []fitoutFinding {
	var findings []fitoutFinding
	inPermList := false
	lineNum := 1
	rest := fm
	for len(rest) > 0 {
		lineNum++
		var line string
		if idx := strings.IndexByte(rest, '\n'); idx >= 0 {
			line = rest[:idx]
			rest = rest[idx+1:]
		} else {
			line = rest
			rest = ""
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "- ") && inPermList {
			perm := strings.ToLower(strings.Trim(strings.TrimSpace(trimmed[2:]), `"'`))
			if dangerousSkillPermissions[perm] && !declaredScopes[perm] {
				findings = append(findings, fitoutFinding{
					RuleID: "SKILL-PERM-001",
					File:   relFile,
					Line:   lineNum,
					Detail: fmt.Sprintf("undeclared dangerous permission %q in SKILL.md frontmatter", perm),
				})
			}
			continue
		}
		colon := strings.IndexByte(trimmed, ':')
		if colon <= 0 {
			inPermList = false
			continue
		}
		key := strings.ToLower(strings.TrimSpace(trimmed[:colon]))
		val := strings.TrimSpace(trimmed[colon+1:])
		if key == "permissions" || key == "scopes" || key == "allowed_tools" || key == "tools" {
			inPermList = val == ""
			if val != "" {
				// Inline list e.g. permissions: [shell:exec, table:read]
				cleaned := strings.Trim(val, "[]")
				for _, part := range strings.Split(cleaned, ",") {
					perm := strings.ToLower(strings.Trim(strings.TrimSpace(part), `"'`))
					if dangerousSkillPermissions[perm] && !declaredScopes[perm] {
						findings = append(findings, fitoutFinding{
							RuleID: "SKILL-PERM-001",
							File:   relFile,
							Line:   lineNum,
							Detail: fmt.Sprintf("undeclared dangerous permission %q in SKILL.md frontmatter", perm),
						})
					}
				}
			}
			continue
		}
		inPermList = false
		if key == "command" || key == "exec" || key == "shell" {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-FM-002",
				File:   relFile,
				Line:   lineNum,
				Detail: fmt.Sprintf("forbidden executable frontmatter directive %q", key),
			})
		}
	}
	return findings
}



func maybeHasBase64Run(s string) bool {
	run := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/' {
			run++
			if run >= 24 {
				return true
			}
		} else {
			run = 0
		}
	}
	return false
}

func decodeBase64Candidate(s string) (string, bool) {
	if len(s) < 24 || len(s) > 4096 {
		return "", false
	}
	dec, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		dec, err = base64.RawStdEncoding.DecodeString(strings.TrimRight(s, "="))
		if err != nil {
			return "", false
		}
	}
	if len(dec) == 0 {
		return "", false
	}
	printable := 0
	for _, b := range dec {
		if b == '\n' || b == '\r' || b == '\t' || (b >= 0x20 && b <= 0x7e) {
			printable++
		}
	}
	if printable*100/len(dec) < 85 {
		return "", false
	}
	return string(dec), true
}

func countZeroWidthRunes(s string) int {
	n := 0
	for _, r := range s {
		switch r {
		case '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff':
			n++
		}
	}
	return n
}

func checkFitoutUISlotsAndEntryURLs(mV2 *extsdk.ManifestV2, mV1 *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.ui_slots",
		Category: "ui",
		Name:     "12 Standard UI Slots & Safe entryUrl Compliance",
		Required: true,
	}

	if mV2 == nil && mV1 == nil {
		res.Status = StatusFail
		res.Detail = "cannot verify UI slots without valid manifest"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	checkedSlots := 0
	checkedEntries := 0
	if mV2 != nil {
		seenIDs := make(map[string]bool, len(mV2.UISlots))
		for i, sl := range mV2.UISlots {
			checkedSlots++
			if !standard12UISlots[sl.Slot] {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("uiSlots[%d] (%s): unknown non-standard UI slot %q (must be one of the 12 standard slots)", i, sl.ID, sl.Slot)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			if seenIDs[sl.ID] {
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("uiSlots[%d]: duplicate slot contribution id %q", i, sl.ID)
				res.DurationMS = time.Since(start).Milliseconds()
				return res
			}
			seenIDs[sl.ID] = true
			if strings.TrimSpace(sl.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(sl.Entry) {
					res.Status = StatusFail
					res.Detail = fmt.Sprintf("uiSlots[%d] (%s): unsafe entryUrl %q", i, sl.ID, sl.Entry)
					res.DurationMS = time.Since(start).Milliseconds()
					return res
				}
			}
		}
	}

	if mV1 != nil && mV1.Contributes.UI != nil {
		for _, blk := range mV1.Contributes.UI.Blocks {
			if strings.TrimSpace(blk.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(blk.Entry) {
					res.Status = StatusFail
					res.Detail = fmt.Sprintf("contributes.ui.blocks[%s]: unsafe entry %q", blk.ID, blk.Entry)
					res.DurationMS = time.Since(start).Milliseconds()
					return res
				}
			}
		}
		for _, p := range mV1.Contributes.UI.Panels {
			if strings.TrimSpace(p.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(p.Entry) {
					res.Status = StatusFail
					res.Detail = fmt.Sprintf("contributes.ui.panels[%s]: unsafe entry %q", p.ID, p.Entry)
					res.DurationMS = time.Since(start).Milliseconds()
					return res
				}
			}
		}
		for _, v := range mV1.Contributes.UI.Views {
			if strings.TrimSpace(v.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(v.Entry) {
					res.Status = StatusFail
					res.Detail = fmt.Sprintf("contributes.ui.views[%s]: unsafe entry %q", v.ID, v.Entry)
					res.DurationMS = time.Since(start).Milliseconds()
					return res
				}
			}
		}
		for _, w := range mV1.Contributes.UI.Widgets {
			if strings.TrimSpace(w.Entry) != "" {
				checkedEntries++
				if !isSafeFitoutEntryURL(w.Entry) {
					res.Status = StatusFail
					res.Detail = fmt.Sprintf("contributes.ui.widgets[%s]: unsafe entry %q", w.ID, w.Entry)
					res.DurationMS = time.Since(start).Milliseconds()
					return res
				}
			}
		}
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d UI slot(s) within 12-slot contract; %d entryUrl(s) verified safe", checkedSlots, checkedEntries)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// isSafeFitoutEntryURL validates either a bundle-local relative asset path (./tone-blocks.json)
// or a safe Web Shell iframe entryUrl (/apps/... or /api/v1/ext/...).
func isSafeFitoutEntryURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed != raw {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return false
		}
	}
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "%2e") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%00") {
		return false
	}
	for _, badScheme := range []string{"javascript:", "data:", "blob:", "vbscript:", "file:", "http://", "https://"} {
		if strings.HasPrefix(lower, badScheme) {
			return false
		}
	}
	if strings.HasPrefix(trimmed, "//") {
		return false
	}
	if strings.HasPrefix(trimmed, "/") {
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.Scheme != "" || parsed.Host != "" {
			return false
		}
		if !strings.HasPrefix(parsed.Path, "/apps/") && !strings.HasPrefix(parsed.Path, "/api/v1/ext/") {
			return false
		}
		return !hasTraversalSegment(parsed.Path)
	}
	// Bundle-relative path (e.g. "./tone-blocks.json" or "ui/index.html").
	if strings.Contains(trimmed, ":") {
		return false
	}
	return !hasTraversalSegment(strings.TrimPrefix(trimmed, "./"))
}

func hasTraversalSegment(p string) bool {
	for len(p) > 0 {
		var seg string
		if idx := strings.IndexByte(p, '/'); idx >= 0 {
			seg = p[:idx]
			p = p[idx+1:]
		} else {
			seg = p
			p = ""
		}
		if seg == ".." || seg == "." {
			return true
		}
	}
	return false
}

func checkFitoutToneIRFiles(bundleDir string, mV1 *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.tone_ir",
		Category: "ui",
		Name:     "L1 Tone IR Declarative Schema & XSS Safety",
		Required: true,
	}

	candidates := make(map[string]bool)
	defaultFile := filepath.Join(bundleDir, "tone-blocks.json")
	if fi, err := os.Stat(defaultFile); err == nil && !fi.IsDir() {
		candidates[defaultFile] = true
	}
	if mV1 != nil && mV1.Contributes.UI != nil {
		for _, blk := range mV1.Contributes.UI.Blocks {
			if blk.Kind == "tone_blocks_ir" && strings.TrimSpace(blk.Entry) != "" {
				if isSafeFitoutEntryURL(blk.Entry) && !strings.HasPrefix(blk.Entry, "/") {
					candidates[filepath.Join(bundleDir, filepath.Clean(blk.Entry))] = true
				}
			}
		}
	}

	if len(candidates) == 0 {
		res.Status = StatusPass
		res.Detail = "no L1 Tone IR JSON documents bundled"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	paths := make([]string, 0, len(candidates))
	for p := range candidates {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	totalBlocks := 0
	for _, p := range paths {
		rel, _ := filepath.Rel(bundleDir, p)
		raw, err := os.ReadFile(p)
		if err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("read Tone IR %q: %v", filepath.ToSlash(rel), err)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		n, vErr := validateToneIRBytes(raw)
		if vErr != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("Tone IR %q invalid: %v", filepath.ToSlash(rel), vErr)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		totalBlocks += n
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d L1 Tone IR document(s) (%d widget node(s)) validated against allowed blocks, fld_* keys, and zero-XSS rules",
		len(paths), totalBlocks)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// validateToneIRBytes validates both canonical FDBase L1 Tone IR formats:
//  1. Tree format (`schema_version: "tone.blocks/v1"`, `root: {id, type, children...}`)
//  2. Flat document format (`blocks: [{type: "MetricStrip"|"DataGridBlock"|"ApprovalActionCard", ...}]`)
func validateToneIRBytes(raw []byte) (int, error) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return 0, fmt.Errorf("invalid JSON: %w", err)
	}
	if err := scanValueForXSS(doc, 0); err != nil {
		return 0, err
	}

	if rootRaw, hasRoot := doc["root"]; hasRoot {
		sv, _ := doc["schema_version"].(string)
		if sv != "" && sv != "tone.blocks/v1" {
			return 0, fmt.Errorf("unsupported Tone IR schema_version %q (expected tone.blocks/v1)", sv)
		}
		rootObj, ok := rootRaw.(map[string]any)
		if !ok {
			return 0, fmt.Errorf("root must be a Tone IR node object")
		}
		return validateToneIRNode(rootObj, 0)
	}

	if blocksRaw, hasBlocks := doc["blocks"]; hasBlocks {
		arr, ok := blocksRaw.([]any)
		if !ok || len(arr) == 0 {
			return 0, fmt.Errorf("blocks must be a non-empty array")
		}
		count := 0
		for i, item := range arr {
			obj, ok := item.(map[string]any)
			if !ok {
				return 0, fmt.Errorf("blocks[%d] must be an object", i)
			}
			n, err := validateToneIRNode(obj, 0)
			if err != nil {
				return 0, fmt.Errorf("blocks[%d]: %w", i, err)
			}
			count += n
		}
		return count, nil
	}

	return 0, fmt.Errorf("Tone IR document must contain either 'root' or 'blocks'")
}

func validateToneIRNode(node map[string]any, depth int) (int, error) {
	if depth > maxToneIRNestingDepth {
		return 0, fmt.Errorf("Tone IR nesting depth exceeds %d", maxToneIRNestingDepth)
	}
	typ, _ := node["type"].(string)
	if !allowedToneIRBlockTypes[typ] {
		return 0, fmt.Errorf("disallowed Tone IR widget type %q", typ)
	}
	if binding, ok := node["binding"].(map[string]any); ok {
		if err := validateToneIRFieldKeys(binding); err != nil {
			return 0, err
		}
	}
	if action, ok := node["action"].(map[string]any); ok {
		if err := validateToneIRFieldKeys(action); err != nil {
			return 0, err
		}
	}
	count := 1
	if childrenRaw, hasChildren := node["children"]; hasChildren {
		children, ok := childrenRaw.([]any)
		if !ok {
			return 0, fmt.Errorf("children must be an array")
		}
		for i, ch := range children {
			chObj, ok := ch.(map[string]any)
			if !ok {
				return 0, fmt.Errorf("children[%d] must be an object", i)
			}
			n, err := validateToneIRNode(chObj, depth+1)
			if err != nil {
				return 0, err
			}
			count += n
		}
	}
	return count, nil
}

func validateToneIRFieldKeys(obj map[string]any) error {
	for k, v := range obj {
		switch {
		case strings.HasSuffix(k, "field_key"):
			if s, ok := v.(string); ok && s != "" && !strings.HasPrefix(s, "fld_") {
				return fmt.Errorf("%s %q must reference an immutable fld_* key", k, s)
			}
		case k == "filter_fields" || k == "context_fields" || k == "field_keys":
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					if s, ok := item.(string); ok && s != "" && !strings.HasPrefix(s, "fld_") {
						return fmt.Errorf("%s entry %q must reference an immutable fld_* key", k, s)
					}
				}
			}
		case k == "columns" || k == "metrics" || k == "form_fields":
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					if m, ok := item.(map[string]any); ok {
						if fk, ok := m["field_key"].(string); ok && fk != "" && !strings.HasPrefix(fk, "fld_") {
							return fmt.Errorf("%s field_key %q must reference an immutable fld_* key", k, fk)
						}
					}
				}
			}
		}
	}
	return nil
}

func scanValueForXSS(v any, depth int) error {
	if depth > maxToneIRNestingDepth+8 {
		return fmt.Errorf("Tone IR structure exceeds maximum depth")
	}
	switch x := v.(type) {
	case string:
		if hasXSSPayload(x) {
			return fmt.Errorf("Tone IR contains disallowed XSS/script payload")
		}
	case map[string]any:
		for _, mv := range x {
			if err := scanValueForXSS(mv, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for _, av := range x {
			if err := scanValueForXSS(av, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func hasXSSPayload(s string) bool {
	if len(s) < 7 {
		return false
	}
	if strings.IndexByte(s, '<') < 0 && strings.IndexByte(s, ':') < 0 && strings.IndexByte(s, '=') < 0 {
		return false
	}
	lower := strings.ToLower(s)
	return strings.Contains(lower, "<script") ||
		strings.Contains(lower, "javascript:") ||
		strings.Contains(lower, "vbscript:") ||
		strings.Contains(lower, "onerror=") ||
		strings.Contains(lower, "onload=") ||
		strings.Contains(lower, "<iframe")
}

func checkFitoutGoldReadiness(mV2 *extsdk.ManifestV2, mV1 *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.gold_readiness",
		Category: "certification",
		Name:     "Gold Fit-Out Readiness (Bilingual, Least-Privilege, x-secret)",
		Required: false,
	}

	var warns []string
	hasEn, hasZh := hasBilingualEntries(mV2.Name)
	descEn, descZh := hasBilingualEntries(mV2.Description)
	if !hasEn || !hasZh {
		warns = append(warns, "name should provide both en and zh-CN")
	}
	if !descEn && !descZh {
		warns = append(warns, "description should provide localized summary")
	}
	if len(mV2.DeclaredScopes) == 0 && len(mV2.Permissions.Scopes) == 0 && strings.TrimSpace(mV2.Permissions.RequiredRole) == "" {
		warns = append(warns, "declare least-privilege declaredScopes or permissions")
	}
	if mV1 != nil {
		secCheck := checkGoldConfigSchemaSecrets(mV1)
		if secCheck.Status == StatusWarn {
			warns = append(warns, secCheck.Detail)
		}
	} else if len(mV2.ConfigSchema) > 0 {
		secCheck := checkGoldConfigSchemaSecrets(mV2.ToManifestV1())
		if secCheck.Status == StatusWarn {
			warns = append(warns, secCheck.Detail)
		}
	}

	if len(warns) > 0 {
		res.Status = StatusWarn
		res.Detail = strings.Join(warns, "; ")
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}
	res.Status = StatusPass
	res.Detail = "bilingual metadata, least-privilege scopes, and x-secret hygiene satisfy Gold Fit-Out standard"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}
