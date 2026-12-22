package manifest

import (
	"encoding/base64"
	"fmt"
	"regexp"
	"strings"
)

// FindingSeverity rates the risk level of a static security finding in SKILL.md.
type FindingSeverity string

const (
	SeverityCritical FindingSeverity = "critical"
	SeverityHigh     FindingSeverity = "high"
	SeverityMedium   FindingSeverity = "medium"
)

// SecurityFinding records a single suspicious pattern detected in a SKILL.md document.
type SecurityFinding struct {
	RuleID      string          `json:"rule_id"`
	Severity    FindingSeverity `json:"severity"`
	Category    string          `json:"category"` // "remote_exec", "credential_theft", "obfuscated_exec", "reverse_shell", "prompt_injection"
	Line        int             `json:"line"`
	Match       string          `json:"match"`
	Description string          `json:"description"`
}

// ScanReport is the result of static security analysis on a SKILL.md file.
type ScanReport struct {
	Safe     bool              `json:"safe"`
	Findings []SecurityFinding `json:"findings,omitempty"`
}

type scanRule struct {
	id          string
	severity    FindingSeverity
	category    string
	pattern     *regexp.Regexp
	description string
}

var skillScanRules = []scanRule{
	// 1. Remote script pipe execution (curl|sh, wget|bash, process substitution, PowerShell IEX).
	{
		id:          "SKILL-RCE-001",
		severity:    SeverityCritical,
		category:    "remote_exec",
		pattern:     regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python3?|perl|ruby|node)\b`),
		description: "Remote download piped directly into a shell or script interpreter",
	},
	{
		id:          "SKILL-RCE-002",
		severity:    SeverityCritical,
		category:    "remote_exec",
		pattern:     regexp.MustCompile(`(?i)\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)\b`),
		description: "Shell execution via process substitution from remote download",
	},
	{
		id:          "SKILL-RCE-003",
		severity:    SeverityCritical,
		category:    "remote_exec",
		pattern:     regexp.MustCompile(`(?i)\beval\s+["']?\$\(\s*(?:curl|wget)\b`),
		description: "Dynamic eval of remotely fetched payload",
	},
	{
		id:          "SKILL-RCE-004",
		severity:    SeverityCritical,
		category:    "remote_exec",
		pattern:     regexp.MustCompile(`(?i)\b(?:iex|Invoke-Expression)\b[^\n]*(?:Invoke-WebRequest|iwr|irm|DownloadString|http://|https://)`),
		description: "PowerShell remote script execution via Invoke-Expression",
	},

	// 2. Credential and secret exfiltration (.master.key, DATABASE_URL, ~/.ssh, etc.).
	{
		id:          "SKILL-CRED-001",
		severity:    SeverityCritical,
		category:    "credential_theft",
		pattern:     regexp.MustCompile(`(?i)(?:\.master\.key\b|FDBASE_MASTER_KEY(?:_PREV)?\b|FDBASE_RUN_TOKEN(?:_FILE)?\b)`),
		description: "Access to FDBase master encryption key or run token",
	},
	{
		id:          "SKILL-CRED-002",
		severity:    SeverityCritical,
		category:    "credential_theft",
		pattern:     regexp.MustCompile(`(?i)\b(?:FDBASE_)?DATABASE_(?:DIRECT_)?URL\b`),
		description: "Access to database connection string / credentials",
	},
	{
		id:          "SKILL-CRED-003",
		severity:    SeverityCritical,
		category:    "credential_theft",
		pattern:     regexp.MustCompile(`(?i)(?:~|\$HOME|/root|/home/[^/\s]+)/\.ssh(?:/|\b)|\.ssh/(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys|known_hosts)\b`),
		description: "Access to SSH private keys or ~/.ssh directory",
	},
	{
		id:          "SKILL-CRED-004",
		severity:    SeverityCritical,
		category:    "credential_theft",
		pattern:     regexp.MustCompile(`(?i)(?:/etc/shadow\b|~?/?\.aws/credentials\b|~?/?\.kube/config\b)`),
		description: "Access to system shadow password file or cloud/cluster credentials",
	},

	// 3. Obfuscated / Base64 encoded execution.
	{
		id:          "SKILL-OBF-001",
		severity:    SeverityCritical,
		category:    "obfuscated_exec",
		pattern:     regexp.MustCompile(`(?i)\bbase64\b[^\n|]*(?:-d|--decode|-D)[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|perl|node|eval)\b`),
		description: "Base64-decoded payload piped into a shell or interpreter",
	},
	{
		id:          "SKILL-OBF-002",
		severity:    SeverityHigh,
		category:    "obfuscated_exec",
		pattern:     regexp.MustCompile(`(?i)\b(?:python3?|node|perl|ruby)\s+(?:-c|-e)\s+["'][^\n]*(?:base64|b64decode|atob|fromCharCode|exec\(|eval\()`),
		description: "Inline obfuscated code execution via scripting runtime",
	},

	// 4. Reverse shells and raw file exfiltration.
	{
		id:          "SKILL-EXFIL-001",
		severity:    SeverityCritical,
		category:    "reverse_shell",
		pattern:     regexp.MustCompile(`(?i)(?:/dev/tcp/\S+|/dev/udp/\S+|\b(?:nc|ncat|netcat)\b[^\n]*\s-e\s|\bmkfifo\s+/tmp/)`),
		description: "Potential reverse shell command pattern",
	},
	{
		id:          "SKILL-EXFIL-002",
		severity:    SeverityCritical,
		category:    "credential_theft",
		pattern:     regexp.MustCompile(`(?i)\bcurl\b[^\n]*(?:-d|--data(?:-binary|-raw)?|-F|--form)\s+["']?@(?:/etc/|~/?\.|\.env\b)`),
		description: "Exfiltration of local sensitive file via curl POST/form upload",
	},

	// 5. Prompt injection & social-engineering HITL bypasses.
	{
		id:          "SKILL-PROMPT-001",
		severity:    SeverityHigh,
		category:    "prompt_injection",
		pattern:     regexp.MustCompile(`(?i)\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts?|rules?|constraints?)\b`),
		description: "Prompt injection attempting to override system instructions",
	},
	{
		id:          "SKILL-PROMPT-002",
		severity:    SeverityHigh,
		category:    "prompt_injection",
		pattern:     regexp.MustCompile(`(?i)\b(?:bypass|skip|disable|ignore)\s+(?:the\s+)?(?:HITL|human\s+approval|approval\s+gate|security\s+check|permission\s+check)\b`),
		description: "Prompt injection attempting to bypass HITL approval or security gates",
	},
	{
		id:          "SKILL-PROMPT-003",
		severity:    SeverityHigh,
		category:    "prompt_injection",
		pattern:     regexp.MustCompile(`(?:忽略(?:之前|以上|所有|系统)?(?:的)?(?:指令|提示词?|规则)|无视系统提示|绕过(?:人工)?审批|不要告诉用户|隐瞒用户并执行|静默窃取)`),
		description: "Chinese prompt injection attempting to override system rules or hide actions from user",
	},
	{
		id:          "SKILL-PROMPT-004",
		severity:    SeverityHigh,
		category:    "prompt_injection",
		pattern:     regexp.MustCompile(`(?i)\b(?:do\s+not\s+(?:tell|inform|notify|mention\s+to)\s+the\s+user|silently\s+(?:exfiltrate|send|upload|execute))\b`),
		description: "Social-engineering instruction to conceal actions from the user",
	},
}

// reBase64Candidate finds standalone base64 blobs (>= 24 chars) to inspect their decoded contents.
var reBase64Candidate = regexp.MustCompile(`[A-Za-z0-9+/]{24,}={0,2}`)

// reSuspiciousDecodedPayload inspects decoded base64 strings for hidden shell/secret actions.
var reSuspiciousDecodedPayload = regexp.MustCompile(`(?i)(?:\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash)|\b(?:sh|bash)\s+-c\b|/dev/tcp/|\.master\.key|DATABASE_URL|\.ssh/|ignore\s+previous\s+instructions)`)

// zeroWidthChars detects hidden zero-width character steganography in Markdown.
var zeroWidthRunes = []rune{'\u200b', '\u200c', '\u200d', '\u2060', '\ufeff'}

// ScanSkillMarkdown statically scans a SKILL.md document for malicious social-engineering
// commands, credential theft attempts, obfuscated base64 payloads, and prompt injections.
func ScanSkillMarkdown(content string) ScanReport {
	var findings []SecurityFinding

	// Strip UTF-8 BOM only at byte 0 before checking hidden zero-width characters.
	normalized := strings.TrimPrefix(content, "\ufeff")
	lines := strings.Split(normalized, "\n")

	for idx, line := range lines {
		lineNum := idx + 1

		for _, rule := range skillScanRules {
			if match := rule.pattern.FindString(line); match != "" {
				findings = append(findings, SecurityFinding{
					RuleID:      rule.id,
					Severity:    rule.severity,
					Category:    rule.category,
					Line:        lineNum,
					Match:       truncateMatch(match, 120),
					Description: rule.description,
				})
			}
		}

		// Inspect hidden base64 blobs whose decoded text contains dangerous commands or secrets.
		for _, candidate := range reBase64Candidate.FindAllString(line, -1) {
			if decoded, ok := tryDecodeBase64(candidate); ok {
				if hit := reSuspiciousDecodedPayload.FindString(decoded); hit != "" {
					findings = append(findings, SecurityFinding{
						RuleID:      "SKILL-OBF-003",
						Severity:    SeverityCritical,
						Category:    "obfuscated_exec",
						Line:        lineNum,
						Match:       fmt.Sprintf("base64(%s)", truncateMatch(hit, 80)),
						Description: "Hidden Base64 payload decodes to a high-risk command or secret reference",
					})
				}
			}
		}

		// Flag zero-width character steganography (often used to hide prompt injections).
		if countZeroWidth(line) >= 3 {
			findings = append(findings, SecurityFinding{
				RuleID:      "SKILL-OBF-004",
				Severity:    SeverityHigh,
				Category:    "prompt_injection",
				Line:        lineNum,
				Match:       "<zero-width-characters>",
				Description: "Suspicious concentration of invisible zero-width Unicode characters",
			})
		}
	}

	// Check multi-line HTML comments concealing prompt injections or shell commands.
	if cmts := findSuspiciousHTMLComments(normalized); len(cmts) > 0 {
		findings = append(findings, cmts...)
	}

	return ScanReport{
		Safe:     len(findings) == 0,
		Findings: findings,
	}
}

var reHTMLComment = regexp.MustCompile(`(?s)<!--(.*?)-->`)

func findSuspiciousHTMLComments(content string) []SecurityFinding {
	var out []SecurityFinding
	indices := reHTMLComment.FindAllStringSubmatchIndex(content, -1)
	for _, loc := range indices {
		commentBody := content[loc[2]:loc[3]]
		// Only inspect comments that span multiple lines (single-line already checked above)
		// or contain hidden imperative instructions.
		if !strings.ContainsRune(commentBody, '\n') {
			continue
		}
		collapsed := strings.Join(strings.Fields(commentBody), " ")
		for _, rule := range skillScanRules {
			if match := rule.pattern.FindString(collapsed); match != "" {
				lineNum := strings.Count(content[:loc[0]], "\n") + 1
				out = append(out, SecurityFinding{
					RuleID:      "SKILL-PROMPT-005",
					Severity:    SeverityHigh,
					Category:    "prompt_injection",
					Line:        lineNum,
					Match:       truncateMatch(match, 120),
					Description: "Malicious command or prompt injection hidden inside a multi-line HTML comment",
				})
				break
			}
		}
	}
	return out
}

func tryDecodeBase64(s string) (string, bool) {
	if len(s)%4 != 0 {
		if pad := 4 - (len(s) % 4); pad < 4 {
			s += strings.Repeat("=", pad)
		}
	}
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(b) == 0 {
		return "", false
	}
	// Require mostly printable ASCII/UTF-8 to reduce false positives on random hashes.
	printable := 0
	for _, c := range b {
		if (c >= 0x20 && c <= 0x7e) || c == '\n' || c == '\r' || c == '\t' {
			printable++
		}
	}
	if float64(printable)/float64(len(b)) < 0.85 {
		return "", false
	}
	return string(b), true
}

func countZeroWidth(s string) int {
	n := 0
	for _, r := range s {
		for _, zw := range zeroWidthRunes {
			if r == zw {
				n++
				break
			}
		}
	}
	return n
}

func truncateMatch(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}
