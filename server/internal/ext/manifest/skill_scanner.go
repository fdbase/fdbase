package manifest

import "github.com/realchendahuang/fdbase/server/pkg/extsdk"

// FindingSeverity rates the risk level of a static security finding in SKILL.md.
type FindingSeverity = extsdk.SkillFindingSeverity

const (
	SeverityCritical FindingSeverity = extsdk.SkillSeverityCritical
	SeverityHigh     FindingSeverity = extsdk.SkillSeverityHigh
	SeverityMedium   FindingSeverity = extsdk.SkillSeverityMedium
)

// SecurityFinding records a single suspicious pattern detected in a SKILL.md document.
type SecurityFinding = extsdk.SkillSecurityFinding

// ScanReport is the result of static security analysis on a SKILL.md file.
type ScanReport = extsdk.SkillScanReport

// ScanSkillMarkdown statically scans a SKILL.md document for malicious social-engineering
// commands, credential theft attempts, obfuscated base64 payloads, invisible/BiDi/Tag
// steganography, multiline wraps, and prompt injections using the canonical extsdk SSOT scanner.
func ScanSkillMarkdown(content string) ScanReport {
	return extsdk.ScanSkillMarkdown(content)
}
