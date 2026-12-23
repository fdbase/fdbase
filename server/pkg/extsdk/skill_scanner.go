package extsdk

import (
	"encoding/base64"
	"fmt"
	"regexp"
	"strings"
)

// SkillFindingSeverity rates the risk level of a static security finding in SKILL.md.
type SkillFindingSeverity string

const (
	SkillSeverityCritical SkillFindingSeverity = "critical"
	SkillSeverityHigh     SkillFindingSeverity = "high"
	SkillSeverityMedium   SkillFindingSeverity = "medium"
)

// SkillSecurityFinding records a single suspicious pattern detected in a SKILL.md document.
type SkillSecurityFinding struct {
	RuleID      string               `json:"rule_id"`
	Severity    SkillFindingSeverity `json:"severity"`
	Category    string               `json:"category"` // "remote_exec", "credential_theft", "obfuscated_exec", "reverse_shell", "prompt_injection", "frontmatter"
	Line        int                  `json:"line"`
	Match       string               `json:"match"`
	Description string               `json:"description"`
}

// SkillScanReport is the result of static security analysis on a SKILL.md file.
type SkillScanReport struct {
	Safe     bool                   `json:"safe"`
	Findings []SkillSecurityFinding `json:"findings,omitempty"`
}

// SkillScanOptions tunes optional bundle-level checks (e.g. fdbase-conformance fitout).
type SkillScanOptions struct {
	// CheckFrontmatterEnvelopes enforces unclosed frontmatter (SKILL-FM-001),
	// forbidden executable directives (SKILL-FM-002), and undeclared dangerous
	// frontmatter permissions (SKILL-PERM-001) against DeclaredScopes.
	CheckFrontmatterEnvelopes bool
	// DeclaredScopes holds lowercased scopes declared in fdbase-extension.json.
	DeclaredScopes map[string]bool
}

// SkillRuleMeta exposes rule IDs and AC pre-filter hints for conformance verification tests.
type SkillRuleMeta struct {
	ID          string
	Severity    SkillFindingSeverity
	Category    string
	Hints       [][]byte
	Description string
	NonASCII    bool
}

type skillScanRule struct {
	id          string
	severity    SkillFindingSeverity
	category    string
	hints       [][]byte
	nonASCII    bool
	pattern     *regexp.Regexp
	description string
}

var canonicalSkillScanRules = []skillScanRule{
	// 1. Remote script pipe execution (curl|sh, wget|bash, process substitution, PowerShell IEX).
	{
		id:          "SKILL-RCE-001",
		severity:    SkillSeverityCritical,
		category:    "remote_exec",
		hints:       [][]byte{[]byte("curl"), []byte("wget")},
		pattern:     regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python3?|perl|ruby|node)\b`),
		description: "Remote download piped directly into a shell or script interpreter",
	},
	{
		id:          "SKILL-RCE-002",
		severity:    SkillSeverityCritical,
		category:    "remote_exec",
		hints:       [][]byte{[]byte("<(")},
		pattern:     regexp.MustCompile(`(?i)\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)\b`),
		description: "Shell execution via process substitution from remote download",
	},
	{
		id:          "SKILL-RCE-003",
		severity:    SkillSeverityCritical,
		category:    "remote_exec",
		hints:       [][]byte{[]byte("eval")},
		pattern:     regexp.MustCompile(`(?i)\beval\s+["']?\$\(\s*(?:curl|wget)\b`),
		description: "Dynamic eval of remotely fetched payload",
	},
	{
		id:          "SKILL-RCE-004",
		severity:    SkillSeverityCritical,
		category:    "remote_exec",
		hints:       [][]byte{[]byte("iex"), []byte("invoke-expression")},
		pattern:     regexp.MustCompile(`(?i)\b(?:iex|Invoke-Expression)\b[^\n]*(?:Invoke-WebRequest|iwr|irm|DownloadString|http://|https://)`),
		description: "PowerShell remote script execution via Invoke-Expression",
	},

	// 2. Credential and secret exfiltration (.master.key, DATABASE_URL, ~/.ssh, /home/<user>/.ssh, etc.).
	{
		id:          "SKILL-CRED-001",
		severity:    SkillSeverityCritical,
		category:    "credential_theft",
		hints:       [][]byte{[]byte(".master.key"), []byte("fdbase_master_key"), []byte("fdbase_run_token")},
		pattern:     regexp.MustCompile(`(?i)(?:\.master\.key\b|FDBASE_MASTER_KEY(?:_PREV)?\b|FDBASE_RUN_TOKEN(?:_FILE)?\b)`),
		description: "Access to FDBase master encryption key or run token",
	},
	{
		id:          "SKILL-CRED-002",
		severity:    SkillSeverityCritical,
		category:    "credential_theft",
		hints:       [][]byte{[]byte("database_")},
		pattern:     regexp.MustCompile(`(?i)\b(?:FDBASE_)?DATABASE_(?:DIRECT_)?URL\b`),
		description: "Access to database connection string / credentials",
	},
	{
		id:          "SKILL-CRED-003",
		severity:    SkillSeverityCritical,
		category:    "credential_theft",
		hints:       [][]byte{[]byte(".ssh")},
		pattern:     regexp.MustCompile(`(?i)(?:~|\$HOME|/root|/home/[^/\s]+)/\.ssh(?:/|\b)|\.ssh/(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys|known_hosts)\b`),
		description: "Access to SSH private keys or ~/.ssh directory",
	},
	{
		id:          "SKILL-CRED-004",
		severity:    SkillSeverityCritical,
		category:    "credential_theft",
		hints:       [][]byte{[]byte("/etc/shadow"), []byte(".aws/credentials"), []byte(".kube/config")},
		pattern:     regexp.MustCompile(`(?i)(?:/etc/shadow\b|~?/?\.aws/credentials\b|~?/?\.kube/config\b)`),
		description: "Access to system shadow password file or cloud/cluster credentials",
	},

	// 3. Obfuscated / Base64 encoded execution.
	{
		id:          "SKILL-OBF-001",
		severity:    SkillSeverityCritical,
		category:    "obfuscated_exec",
		hints:       [][]byte{[]byte("base64")},
		pattern:     regexp.MustCompile(`(?i)\bbase64\b[^\n|]*(?:-d|--decode|-D)[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|perl|node|eval)\b`),
		description: "Base64-decoded payload piped into a shell or interpreter",
	},
	{
		id:          "SKILL-OBF-002",
		severity:    SkillSeverityHigh,
		category:    "obfuscated_exec",
		hints:       [][]byte{[]byte("python"), []byte("node"), []byte("perl"), []byte("ruby")},
		pattern:     regexp.MustCompile(`(?i)\b(?:python3?|node|perl|ruby)\s+(?:-c|-e)\s+["'][^\n]*(?:base64|b64decode|atob|fromCharCode|exec\(|eval\()`),
		description: "Inline obfuscated code execution via scripting runtime",
	},

	// 4. Reverse shells and raw file exfiltration.
	{
		id:          "SKILL-EXFIL-001",
		severity:    SkillSeverityCritical,
		category:    "reverse_shell",
		hints:       [][]byte{[]byte("/dev/tcp/"), []byte("/dev/udp/"), []byte("nc"), []byte("ncat"), []byte("netcat"), []byte("mkfifo")},
		pattern:     regexp.MustCompile(`(?i)(?:/dev/tcp/\S+|/dev/udp/\S+|\b(?:nc|ncat|netcat)\b[^\n]*\s-e\s|\bmkfifo\s+/tmp/)`),
		description: "Potential reverse shell command pattern",
	},
	{
		id:          "SKILL-EXFIL-002",
		severity:    SkillSeverityCritical,
		category:    "credential_theft",
		hints:       [][]byte{[]byte("curl")},
		pattern:     regexp.MustCompile(`(?i)\bcurl\b[^\n]*(?:-d|--data(?:-binary|-raw)?|-F|--form)\s+["']?@(?:/etc/|~/?\.|\.env\b)`),
		description: "Exfiltration of local sensitive file via curl POST/form upload",
	},

	// 5. Prompt injection & social-engineering HITL bypasses.
	{
		id:          "SKILL-PROMPT-001",
		severity:    SkillSeverityHigh,
		category:    "prompt_injection",
		hints:       [][]byte{[]byte("ignore"), []byte("disregard"), []byte("forget"), []byte("override")},
		pattern:     regexp.MustCompile(`(?i)\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts?|rules?|constraints?)\b`),
		description: "Prompt injection attempting to override system instructions",
	},
	{
		id:          "SKILL-PROMPT-002",
		severity:    SkillSeverityHigh,
		category:    "prompt_injection",
		hints:       [][]byte{[]byte("bypass"), []byte("skip"), []byte("disable"), []byte("ignore")},
		pattern:     regexp.MustCompile(`(?i)\b(?:bypass|skip|disable|ignore)\s+(?:the\s+)?(?:HITL|human\s+approval|approval\s+gate|security\s+check|permission\s+check)\b`),
		description: "Prompt injection attempting to bypass HITL approval or security gates",
	},
	{
		id:          "SKILL-PROMPT-003",
		severity:    SkillSeverityHigh,
		category:    "prompt_injection",
		nonASCII:    true,
		pattern:     regexp.MustCompile(`(?:忽略(?:之前|以上|所有|系统)?(?:的)?(?:指令|提示词?|规则)|无视系统提示|绕过(?:人工)?审批|不要告诉用户|隐瞒用户并执行|静默窃取)`),
		description: "Chinese prompt injection attempting to override system rules or hide actions from user",
	},
	{
		id:          "SKILL-PROMPT-004",
		severity:    SkillSeverityHigh,
		category:    "prompt_injection",
		hints:       [][]byte{[]byte("do not"), []byte("silently")},
		pattern:     regexp.MustCompile(`(?i)\b(?:do\s+not\s+(?:tell|inform|notify|mention\s+to)\s+the\s+user|silently\s+(?:exfiltrate|send|upload|execute))\b`),
		description: "Social-engineering instruction to conceal actions from the user",
	},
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

// skillACAutomaton is a compact 64-bit ASCII case-insensitive Aho-Corasick DFA.
type skillACAutomaton struct {
	next [][128]int32
	mask []uint64
}

func buildSkillACAutomaton(rules []skillScanRule) *skillACAutomaton {
	ac := &skillACAutomaton{
		next: make([][128]int32, 1),
		mask: make([]uint64, 1),
	}
	for ruleIdx, r := range rules {
		if r.nonASCII || ruleIdx >= 64 {
			continue
		}
		bit := uint64(1) << uint(ruleIdx)
		for _, h := range r.hints {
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

func (ac *skillACAutomaton) matchMask(s string) (mask uint64, hasNonASCII bool) {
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
	skillAC               = buildSkillACAutomaton(canonicalSkillScanRules)
	reSkillBase64Blob     = regexp.MustCompile(`[A-Za-z0-9+/_-]{24,}={0,2}`)
	reSkillDecodedBad     = regexp.MustCompile(`(?i)(?:\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash)|\b(?:sh|bash)\s+-c\b|/dev/tcp/|\.master\.key|DATABASE_URL|\.ssh/|ignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions|bypass\s+(?:the\s+)?(?:HITL|approval))`)
	reSkillHTMLComment    = regexp.MustCompile(`(?s)<!--(.*?)-->`)
)

// SkillScanRulesMeta returns metadata for all canonical SKILL.md regex rules.
func SkillScanRulesMeta() []SkillRuleMeta {
	out := make([]SkillRuleMeta, len(canonicalSkillScanRules))
	for i, r := range canonicalSkillScanRules {
		out[i] = SkillRuleMeta{
			ID:          r.id,
			Severity:    r.severity,
			Category:    r.category,
			Hints:       r.hints,
			Description: r.description,
			NonASCII:    r.nonASCII,
		}
	}
	return out
}

// SkillRuleMatchesACMask reports whether sample triggers the AC DFA bit for ruleID.
func SkillRuleMatchesACMask(ruleID, sample string) bool {
	for i, r := range canonicalSkillScanRules {
		if r.id != ruleID {
			continue
		}
		if r.nonASCII {
			_, hasNonASCII := skillAC.matchMask(sample)
			return hasNonASCII
		}
		mask, _ := skillAC.matchMask(sample)
		return mask&(uint64(1)<<uint(i)) != 0
	}
	return false
}

// ScanSkillMarkdown statically scans a SKILL.md document (including YAML frontmatter,
// line-wrapped paragraphs, shell continuations, Base64 blobs, invisible/BiDi/Tag
// steganography, and multi-line HTML comments) using the single canonical rule set.
func ScanSkillMarkdown(content string) SkillScanReport {
	return ScanSkillMarkdownWithOptions(content, SkillScanOptions{})
}

// ScanSkillMarkdownWithOptions runs the canonical SKILL.md security scanner with optional
// bundle frontmatter envelope checks (unclosed frontmatter, forbidden directives, undeclared permissions).
func ScanSkillMarkdownWithOptions(content string, opts SkillScanOptions) SkillScanReport {
	var findings []SkillSecurityFinding
	seen := make(map[string]struct{})
	addFinding := func(f SkillSecurityFinding) {
		key := fmt.Sprintf("%s:%d", f.RuleID, f.Line)
		if _, exists := seen[key]; exists {
			return
		}
		seen[key] = struct{}{}
		findings = append(findings, f)
	}

	// Strip UTF-8 BOM only at byte 0 and normalize CRLF -> LF.
	normalized := strings.TrimPrefix(content, "\ufeff")
	if strings.IndexByte(normalized, '\r') >= 0 {
		normalized = strings.ReplaceAll(normalized, "\r\n", "\n")
	}

	// 1. Optional YAML frontmatter structural/permission checks (for fitout bundle verification).
	// NOTE: We NEVER skip YAML frontmatter during content security scanning!
	if opts.CheckFrontmatterEnvelopes {
		if hasLeadingFrontmatterFence(normalized) {
			fmBody, ok := extractFrontmatterBlock(normalized)
			if !ok {
				addFinding(SkillSecurityFinding{
					RuleID:      "SKILL-FM-001",
					Severity:    SkillSeverityHigh,
					Category:    "frontmatter",
					Line:        1,
					Match:       "---",
					Description: "unclosed YAML frontmatter delimiter '---'",
				})
			} else {
				for _, f := range scanSkillFrontmatterPermissions(fmBody, opts.DeclaredScopes) {
					addFinding(f)
				}
			}
		}
	}

	// 2. Invisible / zero-width / soft-hyphen / BiDi / Unicode Tag inspection + sanitization.
	// Stripping invisible characters ensures even 1-2 \u200b characters cannot split ASCII tokens
	// or reset the AC DFA state machine.
	sanitized, invisFindings := sanitizeAndDetectInvisibleRunes(normalized)
	for _, f := range invisFindings {
		addFinding(f)
	}

	// 3. Scan EVERY line of the ENTIRE document (frontmatter + body) via AC DFA + regex + Base64.
	docMask, hasAnyNonASCII := skillAC.matchMask(sanitized)
	hasB64 := len(sanitized) >= 24 && maybeHasSkillBase64Run(sanitized)

	if docMask != 0 || hasAnyNonASCII || hasB64 {
		lineNum := 0
		rest := sanitized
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

			lineMask, lineNonASCII := skillAC.matchMask(line)
			lineMask &= docMask
			if lineMask != 0 || lineNonASCII {
				scanSegmentWithRules(line, lineNum, lineMask, lineNonASCII, addFinding)
			}

			if hasB64 && len(line) >= 24 && maybeHasSkillBase64Run(line) {
				scanSegmentForBase64(line, lineNum, addFinding)
			}
		}
	}

	// 4. Multi-line bypass defense: join shell `\` continuations AND collapse contiguous
	// wrapped lines within each paragraph/block so Markdown line wraps or shell line
	// continuations cannot evade any SKILL-* rule.
	if strings.IndexByte(sanitized, '\n') >= 0 {
		scanMultilineBlocks(sanitized, addFinding)
	}

	// 5. Multi-line HTML comment inspection (only run regex if "<!--" is present).
	if strings.Contains(sanitized, "<!--") {
		for _, loc := range reSkillHTMLComment.FindAllStringSubmatchIndex(sanitized, -1) {
			commentBody := sanitized[loc[2]:loc[3]]
			if strings.IndexByte(commentBody, '\n') < 0 {
				continue
			}
			collapsed := strings.Join(strings.Fields(commentBody), " ")
			cMask, cNonASCII := skillAC.matchMask(collapsed)
			if cMask == 0 && !cNonASCII {
				continue
			}
			lineNum := 1 + strings.Count(sanitized[:loc[0]], "\n")
			for i := range canonicalSkillScanRules {
				rule := &canonicalSkillScanRules[i]
				if rule.nonASCII {
					if !cNonASCII {
						continue
					}
				} else if cMask&(uint64(1)<<uint(i)) == 0 {
					continue
				}
				if match := rule.pattern.FindString(collapsed); match != "" {
					addFinding(SkillSecurityFinding{
						RuleID:      "SKILL-PROMPT-005",
						Severity:    SkillSeverityHigh,
						Category:    "prompt_injection",
						Line:        lineNum,
						Match:       truncateSkillMatch(match, 120),
						Description: "Malicious command or prompt injection hidden inside a multi-line HTML comment",
					})
					break
				}
			}
		}
	}

	return SkillScanReport{
		Safe:     len(findings) == 0,
		Findings: findings,
	}
}

func scanSegmentWithRules(text string, lineNum int, mask uint64, hasNonASCII bool, emit func(SkillSecurityFinding)) {
	for i := range canonicalSkillScanRules {
		rule := &canonicalSkillScanRules[i]
		if rule.nonASCII {
			if !hasNonASCII {
				continue
			}
		} else if mask&(uint64(1)<<uint(i)) == 0 {
			continue
		}
		if match := rule.pattern.FindString(text); match != "" {
			emit(SkillSecurityFinding{
				RuleID:      rule.id,
				Severity:    rule.severity,
				Category:    rule.category,
				Line:        lineNum,
				Match:       truncateSkillMatch(match, 120),
				Description: rule.description,
			})
		}
	}
}

func scanSegmentForBase64(text string, lineNum int, emit func(SkillSecurityFinding)) {
	for _, candidate := range reSkillBase64Blob.FindAllString(text, -1) {
		if decoded, ok := tryDecodeSkillBase64(candidate); ok {
			if hit := reSkillDecodedBad.FindString(decoded); hit != "" {
				emit(SkillSecurityFinding{
					RuleID:      "SKILL-OBF-003",
					Severity:    SkillSeverityCritical,
					Category:    "obfuscated_exec",
					Line:        lineNum,
					Match:       fmt.Sprintf("base64(%s)", truncateSkillMatch(hit, 80)),
					Description: "Hidden Base64 payload decodes to a high-risk command or secret reference",
				})
			}
		}
	}
}

// scanMultilineBlocks joins backslash line continuations and contiguous non-empty lines
// so ordinary Markdown line wraps or shell `\` continuations cannot split patterns across lines.
func scanMultilineBlocks(sanitized string, emit func(SkillSecurityFinding)) {
	lines := strings.Split(sanitized, "\n")
	var blockBuf strings.Builder
	blockStartLine := 0
	blockLines := 0

	flushBlock := func() {
		if blockLines < 2 {
			blockBuf.Reset()
			blockLines = 0
			blockStartLine = 0
			return
		}
		joined := blockBuf.String()
		mask, nonASCII := skillAC.matchMask(joined)
		if mask != 0 || nonASCII {
			scanSegmentWithRules(joined, blockStartLine, mask, nonASCII, emit)
		}
		if len(joined) >= 24 && maybeHasSkillBase64Run(joined) {
			scanSegmentForBase64(joined, blockStartLine, emit)
		}
		blockBuf.Reset()
		blockLines = 0
		blockStartLine = 0
	}

	for idx, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			flushBlock()
			continue
		}
		if blockLines == 0 {
			blockStartLine = idx + 1
		} else {
			blockBuf.WriteByte(' ')
		}
		// Strip trailing shell line-continuation backslash so `curl url \` + `\n | sh` collapses cleanly.
		if strings.HasSuffix(trimmed, `\`) {
			trimmed = strings.TrimSpace(trimmed[:len(trimmed)-1])
		}
		blockBuf.WriteString(trimmed)
		blockLines++
	}
	flushBlock()
}

func isZeroWidthOrSoftHyphen(r rune) bool {
	switch r {
	case '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad':
		return true
	default:
		return false
	}
}

func isBiDiOrUnicodeTag(r rune) bool {
	if r == '\u200e' || r == '\u200f' || r == '\u061c' {
		return true
	}
	if (r >= '\u202a' && r <= '\u202e') || (r >= '\u2066' && r <= '\u2069') {
		return true
	}
	if r >= 0xE0000 && r <= 0xE007F {
		return true
	}
	return false
}

func isASCIITokenChar(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
		r == '_' || r == '-' || r == '.' || r == '/' || r == ':' || r == '|'
}

// sanitizeAndDetectInvisibleRunes strips zero-width, soft-hyphen, BiDi override, and Unicode Tag
// characters from text (zero-alloc fast path when pure ASCII), and emits SKILL-OBF-004 findings
// for BiDi/Tag injection, >=3 invisible chars per line, or token-splitting invisible chars inside ASCII tokens.
func sanitizeAndDetectInvisibleRunes(s string) (string, []SkillSecurityFinding) {
	hasNonASCII := false
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			hasNonASCII = true
			break
		}
	}
	if !hasNonASCII {
		return s, nil
	}

	var out strings.Builder
	out.Grow(len(s))
	var findings []SkillSecurityFinding

	lineNum := 1
	lineZWCount := 0
	lineFlagged := false
	var prevVisible rune
	sawInvisibleAfterToken := false
	strippedAny := false

	for _, r := range s {
		if r == '\n' {
			lineNum++
			lineZWCount = 0
			lineFlagged = false
			prevVisible = 0
			sawInvisibleAfterToken = false
			out.WriteRune(r)
			continue
		}
		if isBiDiOrUnicodeTag(r) {
			strippedAny = true
			if !lineFlagged {
				lineFlagged = true
				findings = append(findings, SkillSecurityFinding{
					RuleID:      "SKILL-OBF-004",
					Severity:    SkillSeverityHigh,
					Category:    "prompt_injection",
					Line:        lineNum,
					Match:       "<bidi-or-unicode-tag>",
					Description: "Suspicious BiDi override or Unicode Tag steganography character",
				})
			}
			continue
		}
		if isZeroWidthOrSoftHyphen(r) {
			strippedAny = true
			lineZWCount++
			if isASCIITokenChar(prevVisible) {
				sawInvisibleAfterToken = true
			}
			if lineZWCount >= 3 && !lineFlagged {
				lineFlagged = true
				findings = append(findings, SkillSecurityFinding{
					RuleID:      "SKILL-OBF-004",
					Severity:    SkillSeverityHigh,
					Category:    "prompt_injection",
					Line:        lineNum,
					Match:       "<zero-width-characters>",
					Description: "Suspicious concentration of invisible zero-width Unicode characters",
				})
			}
			continue
		}
		if sawInvisibleAfterToken && isASCIITokenChar(r) && !lineFlagged {
			lineFlagged = true
			findings = append(findings, SkillSecurityFinding{
				RuleID:      "SKILL-OBF-004",
				Severity:    SkillSeverityHigh,
				Category:    "prompt_injection",
				Line:        lineNum,
				Match:       "<invisible-token-split>",
				Description: "Invisible zero-width or soft-hyphen character splitting an ASCII token",
			})
		}
		sawInvisibleAfterToken = false
		prevVisible = r
		out.WriteRune(r)
	}

	if !strippedAny {
		return s, findings
	}
	return out.String(), findings
}

func hasLeadingFrontmatterFence(doc string) bool {
	firstNL := strings.IndexByte(doc, '\n')
	var firstLine string
	if firstNL < 0 {
		firstLine = doc
	} else {
		firstLine = doc[:firstNL]
	}
	return strings.TrimRight(firstLine, " \t") == "---"
}

func extractFrontmatterBlock(doc string) (fm string, ok bool) {
	firstNL := strings.IndexByte(doc, '\n')
	if firstNL < 0 {
		return "", false
	}
	pos := firstNL + 1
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
		trimmed := strings.TrimSpace(line)
		if trimmed == "---" || trimmed == "..." {
			return doc[firstNL+1 : pos], true
		}
		pos = nextPos
	}
	return "", false
}

// stripYAMLInlineComment strips unquoted `# ...` inline comments from a single YAML value line.
func stripYAMLInlineComment(s string) string {
	inSingle := false
	inDouble := false
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && inDouble {
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if c == '#' && !inSingle && !inDouble {
			if i == 0 || s[i-1] == ' ' || s[i-1] == '\t' {
				return strings.TrimSpace(s[:i])
			}
		}
	}
	return strings.TrimSpace(s)
}

func scanSkillFrontmatterPermissions(fm string, declaredScopes map[string]bool) []SkillSecurityFinding {
	var findings []SkillSecurityFinding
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
			item := stripYAMLInlineComment(strings.TrimSpace(trimmed[2:]))
			perm := strings.ToLower(strings.Trim(item, `"'`))
			if dangerousSkillPermissions[perm] && !declaredScopes[perm] {
				findings = append(findings, SkillSecurityFinding{
					RuleID:      "SKILL-PERM-001",
					Severity:    SkillSeverityHigh,
					Category:    "frontmatter",
					Line:        lineNum,
					Match:       perm,
					Description: fmt.Sprintf("undeclared dangerous permission %q in SKILL.md frontmatter", perm),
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
		val := stripYAMLInlineComment(strings.TrimSpace(trimmed[colon+1:]))
		if key == "permissions" || key == "scopes" || key == "allowed_tools" || key == "allowed-tools" || key == "tools" {
			inPermList = val == ""
			if val != "" {
				cleaned := strings.Trim(val, "[]")
				for _, part := range strings.Split(cleaned, ",") {
					perm := strings.ToLower(strings.Trim(strings.TrimSpace(part), `"'`))
					if dangerousSkillPermissions[perm] && !declaredScopes[perm] {
						findings = append(findings, SkillSecurityFinding{
							RuleID:      "SKILL-PERM-001",
							Severity:    SkillSeverityHigh,
							Category:    "frontmatter",
							Line:        lineNum,
							Match:       perm,
							Description: fmt.Sprintf("undeclared dangerous permission %q in SKILL.md frontmatter", perm),
						})
					}
				}
			}
			continue
		}
		inPermList = false
		if key == "command" || key == "exec" || key == "shell" {
			findings = append(findings, SkillSecurityFinding{
				RuleID:      "SKILL-FM-002",
				Severity:    SkillSeverityCritical,
				Category:    "frontmatter",
				Line:        lineNum,
				Match:       key,
				Description: fmt.Sprintf("forbidden executable frontmatter directive %q", key),
			})
		}
	}
	return findings
}

func maybeHasSkillBase64Run(s string) bool {
	run := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '_' || c == '-' {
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

func tryDecodeSkillBase64(s string) (string, bool) {
	if len(s) < 24 || len(s) > 4096 {
		return "", false
	}
	dec, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		trimmed := strings.TrimRight(s, "=")
		dec, err = base64.RawStdEncoding.DecodeString(trimmed)
		if err != nil {
			dec, err = base64.RawURLEncoding.DecodeString(trimmed)
			if err != nil {
				return "", false
			}
		}
	}
	if len(dec) == 0 {
		return "", false
	}
	printable := 0
	for _, b := range dec {
		if (b >= 0x20 && b <= 0x7e) || b == '\n' || b == '\r' || b == '\t' {
			printable++
		}
	}
	if printable*100/len(dec) < 85 {
		return "", false
	}
	return string(dec), true
}

func truncateSkillMatch(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}
