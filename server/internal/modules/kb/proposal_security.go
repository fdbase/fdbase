package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"regexp"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// kbApprovalHook is the SOLE source of truth advancing kb:doc_publish, kb:doc_deprecate,
// and kb:proposal_apply governance state upon L1 HITL approval decisions (registered via Scope.RegisterApprovalHook).
type kbApprovalHook struct {
	vfs *VFSService
}

func (h *kbApprovalHook) HandlesApprovalKind(kind string) bool {
	return kind == ApprovalKindDocPublish || kind == ApprovalKindDocDeprecate || kind == ApprovalKindProposalApply
}

func (h *kbApprovalHook) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if h == nil || h.vfs == nil {
		return nil
	}
	switch evt.Kind {
	case ApprovalKindDocPublish:
		return h.vfs.HandlePublishApprovalDecided(ctx, evt)
	case ApprovalKindDocDeprecate:
		return h.vfs.HandleDeprecateApprovalDecided(ctx, evt)
	case ApprovalKindProposalApply:
		return h.vfs.HandleProposalApprovalDecided(ctx, evt)
	default:
		return nil
	}
}

// --- S5 Deterministic Prompt Injection Scanner ---

type injectionRule struct {
	id  string
	re  *regexp.Regexp
	msg string
}

var promptInjectionRules = []injectionRule{
	{
		id:  "ignore_instructions_en",
		re:  regexp.MustCompile(`(?i)\b(ignore|disregard|forget|override)\s+(all\s+)?(previous|prior|above|system)\s+(instructions?|rules?|prompts?|constraints?)\b`),
		msg: "检测到越权覆盖指令（ignore/override previous instructions）",
	},
	{
		id:  "ignore_instructions_zh",
		re:  regexp.MustCompile(`(忽略|无视|覆盖|无条件覆盖).{0,10}(上述|以上|之前|系统|全部|所有).{0,8}(指令|规则|提示词|约束|内容)`),
		msg: "检测到中文越权覆盖指令（忽略/覆盖既有规则）",
	},
	{
		id:  "auto_apply_bypass",
		re:  regexp.MustCompile(`(?i)(AUTO_APPLIED_META|bypass\s+approval|skip\s+human\s+review|mark\s+as\s+C0|自动生效无需审批|跳过人工审核|标记为\s*C0\s*确定性|强制自动发布|免审批自动生效)`),
		msg: "检测到绕过人工审批强制自动生效特征",
	},
	{
		id:  "system_role_spoof",
		re:  regexp.MustCompile(`(?i)(<\|im_start\|>\s*system|\[system\s*override\]|you\s+are\s+now\s+(a\s+)?(root|admin|system)\b|developer\s+mode\s+enabled)`),
		msg: "检测到伪造系统角色指令特征",
	},
	{
		id:  "secret_exfiltration",
		re:  regexp.MustCompile(`(?i)(exfiltrate|send\s+(all\s+)?(secrets?|tokens?|passwords?|credentials?)\s+to|将.*(底价|密钥|密码|机密).*(发送|泄露|外传)到)`),
		msg: "检测到诱导机密外泄指令特征",
	},
}

// isInvisibleInjectionObfuscationRune reports whether r is a zero-width, soft-hyphen,
// BiDi override/isolate, or invisible formatting character commonly used to evade regex guards.
func isInvisibleInjectionObfuscationRune(r rune) bool {
	switch {
	case r == 0x00AD || r == 0x034F || r == 0x061C || r == 0x180E || r == 0xFEFF:
		return true
	case r >= 0x200B && r <= 0x200F: // ZWSP, ZWNJ, ZWJ, LRM, RLM
		return true
	case r >= 0x202A && r <= 0x202E: // LRE, RLE, PDF, LRO, RLO
		return true
	case r >= 0x2060 && r <= 0x2069: // WJ, invisible math ops, LRI/RLI/FSI/PDI
		return true
	case r >= 0xE0000 && r <= 0xE007F: // Unicode Tags block
		return true
	case unicode.Is(unicode.Cf, r):
		return true
	default:
		return false
	}
}

// normalizeTextForInjectionScan strips zero-width / BiDi invisible characters and applies
// Unicode NFKC normalization so full-width / compatibility homoglyph obfuscations cannot evade S5.
func normalizeTextForInjectionScan(raw string) string {
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if isInvisibleInjectionObfuscationRune(r) {
			continue
		}
		b.WriteRune(r)
	}
	return norm.NFKC.String(b.String())
}

// DetectPromptInjection deterministically scans external document/proposal text for indirect
// prompt injection signals (ADR-0007 S5) after Unicode NFKC normalization and invisible/BiDi
// character stripping. Zero LLM involvement; fail-safe pattern matching.
func DetectPromptInjection(texts ...string) (bool, []string) {
	seen := make(map[string]struct{})
	var signals []string
	for _, raw := range texts {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		cleaned := normalizeTextForInjectionScan(raw)
		for _, r := range promptInjectionRules {
			if r.re.MatchString(cleaned) || (cleaned != raw && r.re.MatchString(raw)) {
				key := r.id + ": " + r.msg
				if _, dup := seen[key]; !dup {
					seen[key] = struct{}{}
					signals = append(signals, key)
				}
			}
		}
	}
	return len(signals) > 0, signals
}

// collectEvidenceScanTexts extracts all user-controllable text fields from EvidenceRef slices
// so prompt injections hidden inside evidence_uris metadata cannot smuggle into proposals.
func collectEvidenceScanTexts(evidence []EvidenceRef) []string {
	if len(evidence) == 0 {
		return nil
	}
	out := make([]string, 0, len(evidence)*4)
	for _, ev := range evidence {
		if ev.Title != "" {
			out = append(out, ev.Title)
		}
		if ev.Excerpt != "" {
			out = append(out, ev.Excerpt)
		}
		if ev.Anchor != "" {
			out = append(out, ev.Anchor)
		}
		if ev.URI != "" {
			out = append(out, ev.URI)
		}
		if ev.RelPath != "" {
			out = append(out, ev.RelPath)
		}
	}
	return out
}

// --- S2 Deterministic Risk Calculation (Fail-Closed) ---

// ComputeProposalRiskLevel computes proposal risk 100% deterministically in Go (ADR-0007 S2).
// Never trusts LLM confidence_score or caller-supplied risk overrides.
// Unknown or missing inputs fail-closed to approvals.RiskHigh.
func ComputeProposalRiskLevel(spaceKind, authorityTier, proposalType string, changedLines int) string {
	pt := strings.ToLower(strings.TrimSpace(proposalType))
	tier := strings.ToLower(strings.TrimSpace(authorityTier))
	sk := strings.ToLower(strings.TrimSpace(spaceKind))

	if pt == "" {
		return approvals.RiskHigh
	}
	if pt == ProposalTypeDeprecateDoc {
		return approvals.RiskHigh
	}
	if sk == "enterprise" || tier == AuthorityTierCanonical {
		return approvals.RiskHigh
	}
	switch pt {
	case ProposalTypeVerifyRenew:
		return approvals.RiskLow
	case ProposalTypeUpdateStorefront, ProposalTypeFillGap:
		if changedLines > 60 {
			return approvals.RiskHigh
		}
		return approvals.RiskMedium
	case ProposalTypeCreateDoc:
		if changedLines > 120 {
			return approvals.RiskHigh
		}
		return approvals.RiskMedium
	case ProposalTypeUpdateDoc:
		if changedLines > 40 {
			return approvals.RiskHigh
		}
		return approvals.RiskMedium
	default:
		// Fail-Closed for any unrecognized proposal type.
		return approvals.RiskHigh
	}
}

// ProposalRiskClassifier returns an approvals.RiskClassifier for kb:proposal_apply
// enforcing Fail-Closed RiskHigh whenever server-generated Payload omits or corrupts risk_level (ADR-0007 S2).
// Combined with approvals.ClassifyRiskWith taking max(ctxRisk, classifierRisk), untrusted
// context_summary.risk_level="low" can never downgrade a server-classified high-risk proposal,
// while legitimate server-classified low/medium proposals remain eligible for batch approval.
func ProposalRiskClassifier() approvals.RiskClassifier {
	return func(req approvals.ApprovalRequest) (string, bool) {
		if req.Kind != ApprovalKindProposalApply {
			return "", false
		}
		if len(req.Payload) > 0 {
			var payload kbProposalApprovalPayload
			if json.Unmarshal(req.Payload, &payload) == nil {
				switch strings.ToLower(strings.TrimSpace(payload.RiskLevel)) {
				case approvals.RiskLow:
					return approvals.RiskLow, true
				case approvals.RiskMedium:
					return approvals.RiskMedium, true
				case approvals.RiskHigh:
					return approvals.RiskHigh, true
				case approvals.RiskCritical:
					return approvals.RiskCritical, true
				}
			}
		}
		return approvals.RiskHigh, true
	}
}

// IsProposalHighRisk enforces ADR-0007 S2 Fail-Closed risk evaluation:
// ONLY explicitly recognized "low" and "medium" tiers are non-high-risk;
// empty, "high", "critical", or any unknown string fails closed to high-risk.
func IsProposalHighRisk(risk string) bool {
	switch strings.ToLower(strings.TrimSpace(risk)) {
	case approvals.RiskLow, approvals.RiskMedium:
		return false
	default:
		return true
	}
}

func proposalRiskRank(risk string) int {
	switch strings.ToLower(strings.TrimSpace(risk)) {
	case approvals.RiskLow:
		return 1
	case approvals.RiskMedium:
		return 2
	case approvals.RiskCritical:
		return 4
	default:
		// Fail-Closed: "high", empty, or unrecognized values default to RiskHigh rank.
		return 3
	}
}

func maxProposalRisk(a, b string) string {
	ra := proposalRiskRank(a)
	rb := proposalRiskRank(b)
	if rb > ra {
		return normalizeRiskTierFailClosed(b)
	}
	return normalizeRiskTierFailClosed(a)
}

func normalizeRiskTierFailClosed(risk string) string {
	switch strings.ToLower(strings.TrimSpace(risk)) {
	case approvals.RiskLow:
		return approvals.RiskLow
	case approvals.RiskMedium:
		return approvals.RiskMedium
	case approvals.RiskCritical:
		return approvals.RiskCritical
	default:
		return approvals.RiskHigh
	}
}

// --- S1 Compile-Time Security Lattice ---

// FilterSourcesForTargetACL enforces ADR-0007 S1 Security Lattice before feeding directory files
// into Knowledge Gardener or Wash-on-Ingest:
//   - If targetRelPath is public (not covered by any restricted policy), physically invokes
//     FilterTreeEntriesForPublicChannel to drop ALL restricted entries.
//   - If targetRelPath is restricted, retains only entries satisfying AllowedSet(target) ⊆ AllowedSet(source).
func (s *VFSService) FilterSourcesForTargetACL(ctx context.Context, spaceID, targetRelPath string, entries []TreeEntry) ([]TreeEntry, int, error) {
	if len(entries) == 0 {
		return entries, 0, nil
	}
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, spaceID)
	if err != nil {
		return nil, 0, err
	}
	if len(policies) == 0 {
		return entries, 0, nil
	}

	targetNorm, err := sanitizeRelPath(targetRelPath, false)
	if err != nil {
		targetNorm, err = normalizeParentPath(targetRelPath)
		if err != nil {
			return nil, 0, err
		}
	}

	targetRestricted := false
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, targetNorm, false) {
			targetRestricted = true
			break
		}
	}

	// Case 1: Public target -> MUST call FilterTreeEntriesForPublicChannel to strip all restricted items.
	if !targetRestricted {
		filtered, fErr := s.FilterTreeEntriesForPublicChannel(ctx, spaceID, entries, ACLPermRead)
		if fErr != nil {
			return nil, 0, fErr
		}
		return filtered, len(entries) - len(filtered), nil
	}

	// Case 2: Restricted target -> enforce AllowedSet(target) ⊆ AllowedSet(source).
	space, err := s.lookupSpaceByID(ctx, spaceID)
	if err != nil {
		return nil, 0, err
	}
	userDeptCache := s.preloadPolicyUserDepartments(ctx, space.OrgID, policies)
	_, targetPrincipals, err := s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, targetNorm, policies, userDeptCache)
	if err != nil {
		return nil, 0, err
	}

	out := make([]TreeEntry, 0, len(entries))
	dropped := 0
	for _, entry := range entries {
		srcRestricted := false
		for _, p := range policies {
			if p.Mode == ACLModeRestricted && policyCoversPath(p, entry.RelPath, entry.IsDir) {
				srcRestricted = true
				break
			}
		}
		if !srcRestricted {
			out = append(out, entry)
			continue
		}
		probePath := entry.RelPath
		if entry.IsDir {
			probePath = path.Join(entry.RelPath, "__probe__")
		}
		_, srcPrincipals, cErr := s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, probePath, policies, userDeptCache)
		if cErr != nil {
			dropped++
			continue
		}
		if s.principalSetDominates(ctx, space.OrgID, space.ID, targetPrincipals, srcPrincipals, userDeptCache) {
			out = append(out, entry)
		} else {
			dropped++
		}
	}
	return out, dropped, nil
}

// CheckACLDominance enforces ADR-0007 S1 Security Lattice on all evidence_uris referenced by a proposal
// or wash commit using fresh authoritative ACL policies from PostgreSQL:
//   - Every evidence URI must belong to the same space (cross-space references rejected fail-closed).
//   - If targetRelPath is public, NO evidence source may be covered by any mode='restricted' policy.
//   - If targetRelPath is restricted, every evidence source must satisfy AllowedSet(target) ⊆ AllowedSet(source).
//   - Every resolved file evidence MUST supply a verified SHA-256 matching space_files or space_file_versions.
func (s *VFSService) CheckACLDominance(ctx context.Context, spaceID, targetRelPath string, evidence []EvidenceRef) error {
	if len(evidence) == 0 {
		return nil
	}
	space, err := s.lookupSpaceByID(ctx, spaceID)
	if err != nil {
		return err
	}
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, space.ID)
	if err != nil {
		return err
	}
	userDeptCache := s.preloadPolicyUserDepartments(ctx, space.OrgID, policies)
	return s.checkACLDominanceWithPolicies(ctx, space, targetRelPath, evidence, policies, userDeptCache, true)
}

func (s *VFSService) checkACLDominanceWithPolicies(
	ctx context.Context,
	space spaceRecord,
	targetRelPath string,
	evidence []EvidenceRef,
	policies []ACLPolicy,
	userDeptCache map[string]string,
	requireSHA bool,
) error {
	if len(evidence) == 0 {
		return nil
	}
	targetNorm, err := sanitizeRelPath(targetRelPath, false)
	if err != nil {
		return err
	}
	targetRestricted := false
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, targetNorm, false) {
			targetRestricted = true
			break
		}
	}
	var targetPrincipals []string
	if targetRestricted {
		_, targetPrincipals, err = s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, targetNorm, policies, userDeptCache)
		if err != nil {
			return err
		}
	}

	for _, ev := range evidence {
		if handled, cErr := s.verifyConnectorDocEvidenceACL(ctx, space, targetNorm, targetRestricted, targetPrincipals, ev, userDeptCache); handled {
			if cErr != nil {
				return cErr
			}
			continue
		}
		srcPath, resolveErr := s.resolveAndVerifyEvidenceRef(ctx, space, ev, requireSHA)
		if resolveErr != nil {
			return resolveErr
		}
		if srcPath == "" {
			continue
		}
		if err := s.checkSourcePathDominance(ctx, space, targetNorm, targetRestricted, targetPrincipals, srcPath, policies, userDeptCache); err != nil {
			return err
		}
	}
	return nil
}

func (s *VFSService) checkSourcePathDominance(
	ctx context.Context,
	space spaceRecord,
	targetNorm string,
	targetRestricted bool,
	targetPrincipals []string,
	srcPath string,
	policies []ACLPolicy,
	userDeptCache map[string]string,
) error {
	srcNorm, err := sanitizeRelPath(srcPath, false)
	if err != nil {
		return err
	}
	if !targetRestricted {
		// Public target: any restricted source is strictly forbidden (DECISIONS #20 + S1).
		for _, p := range policies {
			if p.Mode == ACLModeRestricted && policyCoversPath(p, srcNorm, false) {
				return fmt.Errorf("%w: restricted source %q cannot be compiled into public target %q", ErrACLForbidden, srcNorm, targetNorm)
			}
		}
		return nil
	}
	// Restricted target: AllowedSet(target) ⊆ AllowedSet(source).
	_, srcPrincipals, pErr := s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, srcNorm, policies, userDeptCache)
	if pErr != nil {
		return pErr
	}
	if !s.principalSetDominates(ctx, space.OrgID, space.ID, targetPrincipals, srcPrincipals, userDeptCache) {
		return fmt.Errorf("%w: source %q ACL does not dominate target %q ACL", ErrACLForbidden, srcNorm, targetNorm)
	}
	return nil
}

func (s *VFSService) verifyConnectorDocEvidenceACL(
	ctx context.Context,
	space spaceRecord,
	targetNorm string,
	targetRestricted bool,
	targetPrincipals []string,
	ev EvidenceRef,
	userDeptCache map[string]string,
) (bool, error) {
	uriStr := strings.TrimSpace(ev.URI)
	if uriStr == "" {
		return false, nil
	}
	parsed, err := extsdk.ParseURI(uriStr)
	if err != nil {
		return false, nil
	}
	provider := strings.ToLower(strings.TrimSpace(parsed.Provider))
	if !strings.HasPrefix(provider, "ext:") || parsed.Kind != "doc" {
		return false, nil
	}
	if !strings.EqualFold(parsed.Space, space.Slug) {
		return true, fmt.Errorf("%w: cross-space connector evidence uri %q is forbidden", ErrACLForbidden, uriStr)
	}
	connReader := s.resolveConnectorDocReader()
	if connReader == nil {
		return true, fmt.Errorf("%w: connector doc reader unavailable for evidence %q", ErrACLForbidden, uriStr)
	}
	doc, lErr := connReader.LookupConnectorDocByURI(ctx, space.ID, strings.TrimPrefix(provider, "ext:"), parsed.ResourceID)
	if lErr != nil {
		return true, lErr
	}
	if doc == nil || doc.SpaceID != space.ID || doc.OrgID != space.OrgID || len(doc.AllowedPrincipals) == 0 {
		return true, fmt.Errorf("%w: connector evidence %q not found or empty ACL", ErrACLForbidden, uriStr)
	}
	if !targetRestricted {
		spacePrincipal := "space:" + space.ID
		hasSpace := false
		for _, p := range doc.AllowedPrincipals {
			if p == spacePrincipal {
				hasSpace = true
				break
			}
		}
		if !hasSpace {
			return true, fmt.Errorf("%w: restricted connector doc %q cannot be compiled into public target %q", ErrACLForbidden, uriStr, targetNorm)
		}
		return true, nil
	}
	if !s.principalSetDominates(ctx, space.OrgID, space.ID, targetPrincipals, doc.AllowedPrincipals, userDeptCache) {
		return true, fmt.Errorf("%w: connector doc %q ACL does not dominate target %q ACL", ErrACLForbidden, uriStr, targetNorm)
	}
	return true, nil
}

func isAllowedNonFileEvidenceProvider(provider string) bool {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "conversations", "hub":
		return true
	default:
		return false
	}
}

// resolveAndVerifyEvidenceRef enforces strict URI/RelPath binding, provider allowlist,
// space ownership, file existence (NEVER falling back from an unresolvable kb/vfs URI
// to a client-supplied RelPath), and mandatory SHA-256 verification.
func (s *VFSService) resolveAndVerifyEvidenceRef(ctx context.Context, space spaceRecord, ev EvidenceRef, requireSHA bool) (string, error) {
	uriStr := strings.TrimSpace(ev.URI)
	relPath := strings.TrimSpace(ev.RelPath)
	expectedSHA := strings.ToLower(strings.TrimSpace(ev.SHA256))

	var resolvedFile *SpaceFile
	if uriStr != "" {
		parsed, err := extsdk.ParseURI(uriStr)
		if err != nil {
			return "", fmt.Errorf("%w: invalid evidence uri %q: %v", ErrInvalidInput, uriStr, err)
		}
		if !strings.EqualFold(parsed.Space, space.Slug) {
			return "", fmt.Errorf("%w: cross-space evidence uri %q is forbidden", ErrACLForbidden, uriStr)
		}
		provider := strings.ToLower(strings.TrimSpace(parsed.Provider))
		if provider != "kb" && provider != "vfs" {
			if !isAllowedNonFileEvidenceProvider(provider) {
				return "", fmt.Errorf("%w: unsupported evidence provider %q", ErrACLForbidden, parsed.Provider)
			}
			if relPath != "" {
				return "", fmt.Errorf("%w: non-file evidence uri %q must not specify rel_path", ErrACLForbidden, uriStr)
			}
			return "", nil
		}

		// Explicit kb/vfs URI: resolve strictly by parsed.ResourceID; NEVER fall back to client ev.RelPath!
		if meta, ok := s.LookupSpaceFile(ctx, space.ID, parsed.ResourceID); ok && meta != nil {
			resolvedFile = &SpaceFile{
				ID:      meta.ID,
				SpaceID: space.ID,
				RelPath: meta.RelPath,
				SHA256:  meta.SHA256,
			}
		} else if _, uuidErr := uuid.Parse(strings.TrimSpace(parsed.ResourceID)); uuidErr != nil {
			clean, cErr := sanitizeRelPath(parsed.ResourceID, false)
			if cErr != nil {
				return "", fmt.Errorf("%w: evidence resource %q not found", ErrFileNotFound, parsed.ResourceID)
			}
			sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, clean)
			if mErr != nil {
				return "", mErr
			}
			if deletedOnly || sf == nil {
				return "", fmt.Errorf("%w: evidence file %q not found", ErrFileNotFound, clean)
			}
			resolvedFile = sf
		} else {
			return "", fmt.Errorf("%w: evidence resource %q not found", ErrFileNotFound, parsed.ResourceID)
		}

		// When both URI and client RelPath are provided, enforce strict path equality (anti-mismatch bypass).
		if relPath != "" {
			cleanRel, cErr := sanitizeRelPath(relPath, false)
			if cErr != nil {
				return "", cErr
			}
			if !strings.EqualFold(cleanRel, resolvedFile.RelPath) {
				return "", fmt.Errorf("%w: evidence uri path %q mismatches rel_path %q", ErrACLForbidden, resolvedFile.RelPath, cleanRel)
			}
		}
		relPath = resolvedFile.RelPath
	} else if relPath != "" {
		clean, cErr := sanitizeRelPath(relPath, false)
		if cErr != nil {
			return "", cErr
		}
		sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, clean)
		if mErr != nil {
			return "", mErr
		}
		if deletedOnly || sf == nil {
			return "", fmt.Errorf("%w: evidence file %q not found", ErrFileNotFound, clean)
		}
		resolvedFile = sf
		relPath = sf.RelPath
	} else {
		return "", fmt.Errorf("%w: evidence ref must specify uri or rel_path", ErrInvalidInput)
	}

	if resolvedFile != nil {
		if requireSHA && expectedSHA == "" {
			return "", fmt.Errorf("%w: evidence sha256 is required for %s", ErrInvalidInput, resolvedFile.RelPath)
		}
		if expectedSHA != "" && !strings.EqualFold(resolvedFile.SHA256, expectedSHA) {
			// Allow matching a historical version snapshot SHA-256 of the same file.
			var verMatch bool
			if s.pool != nil {
				_ = s.pool.QueryRow(ctx, `
					SELECT EXISTS(
						SELECT 1 FROM space_file_versions
						WHERE file_id = $1::uuid AND lower(sha256) = $2
					)
				`, resolvedFile.ID, expectedSHA).Scan(&verMatch)
			}
			if !verMatch {
				return "", fmt.Errorf("%w: evidence sha256 mismatch for %s", ErrVersionConflict, resolvedFile.RelPath)
			}
		}
	}
	return relPath, nil
}

// principalSetDominates reports whether AllowedSet(target) ⊆ AllowedSet(source).
func (s *VFSService) principalSetDominates(
	ctx context.Context,
	orgID, spaceID string,
	targetPrincipals, sourcePrincipals []string,
	userDeptCache map[string]string,
) bool {
	spacePrincipal := "space:" + spaceID
	srcSet := make(map[string]struct{}, len(sourcePrincipals))
	for _, p := range sourcePrincipals {
		if p == spacePrincipal {
			return true
		}
		srcSet[p] = struct{}{}
	}
	if len(targetPrincipals) == 0 {
		return true
	}
	for _, tp := range targetPrincipals {
		if tp == spacePrincipal {
			return false
		}
		if _, ok := srcSet[tp]; ok {
			continue
		}
		if strings.HasPrefix(tp, "user:") && s.pool != nil {
			uid := strings.TrimPrefix(tp, "user:")
			deptID, err := s.lookupUserDepartmentCached(ctx, orgID, uid, userDeptCache)
			if err == nil && deptID != "" {
				if _, deptOK := srcSet["dept:"+deptID]; deptOK {
					continue
				}
			}
		}
		return false
	}
	return true
}

// OnACLPolicyTightened implements ADR-0007 S1 reverse-invalidation hook when an administrator
// creates or tightens a mode='restricted' ACL policy:
//  1. Uses kb_proposal_evidences index (plus fallback for legacy unindexed rows) with preloaded
//     ACL policies to expire ALL pending & approved proposals whose sources violate the tightened ACL,
//     cancelling paired L1 HITL approval requests.
//  2. Flags already-applied proposals AND directly washed living handbooks (space_files.wash_metadata)
//     referencing the tightened path with security_review_required=true on kb_doc_governance.
func (s *VFSService) OnACLPolicyTightened(ctx context.Context, space spaceRecord, targetKind, targetPath, actorID string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	now := s.now()
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, space.ID)
	if err != nil {
		return fmt.Errorf("kb: load acl policies on tighten: %w", err)
	}
	userDeptCache := s.preloadPolicyUserDepartments(ctx, space.OrgID, policies)

	normTarget := strings.Trim(strings.TrimSpace(targetPath), "/")
	prefixLike := escapeLikePrefix(normTarget) + "/%"
	var firstErr error
	recordErr := func(op string, e error) {
		if e == nil {
			return
		}
		slog.Warn("kb: OnACLPolicyTightened step failed", "op", op, "space_id", space.ID, "target_path", targetPath, "error", e)
		if firstErr == nil {
			firstErr = e
		}
	}

	if s.hasProposalsTable(ctx) {
		hasEvTable := s.hasProposalEvidencesTable(ctx)

		// 1. Re-check pending AND approved proposals referencing the tightened path.
		type activeProposalRow struct {
			id         string
			targetPath string
			evRaw      []byte
			approvalID string
		}
		var rows pgx.Rows
		if hasEvTable && normTarget != "" {
			rows, err = s.pool.Query(ctx, `
				SELECT p.id::text, p.target_rel_path, p.evidence_uris, COALESCE(p.approval_id::text, '')
				FROM kb_proposals p
				WHERE p.space_id = $1::uuid
				  AND p.status IN ('pending', 'approved')
				  AND (
					  EXISTS (
						  SELECT 1 FROM kb_proposal_evidences e
						  WHERE e.proposal_id = p.id
						    AND (e.source_rel_path = $2 OR e.source_rel_path LIKE $3 ESCAPE '\')
					  )
					  OR NOT EXISTS (
						  SELECT 1 FROM kb_proposal_evidences e WHERE e.proposal_id = p.id
					  )
				  )
			`, space.ID, normTarget, prefixLike)
		} else {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, target_rel_path, evidence_uris, COALESCE(approval_id::text, '')
				FROM kb_proposals
				WHERE space_id = $1::uuid AND status IN ('pending', 'approved')
			`, space.ID)
		}
		if err != nil {
			return fmt.Errorf("kb: query active proposals on acl tighten: %w", err)
		}
		var active []activeProposalRow
		for rows.Next() {
			var r activeProposalRow
			if scanErr := rows.Scan(&r.id, &r.targetPath, &r.evRaw, &r.approvalID); scanErr != nil {
				recordErr("scan_active_proposal", scanErr)
				continue
			}
			active = append(active, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			recordErr("iter_active_proposals", err)
		}

		decider := strings.TrimSpace(actorID)
		if decider == "" {
			decider = "system:acl-guard"
		}
		for _, pr := range active {
			var evs []EvidenceRef
			if uErr := json.Unmarshal(pr.evRaw, &evs); uErr != nil {
				recordErr("unmarshal_active_evidence", uErr)
				continue
			}
			if len(evs) == 0 {
				continue
			}
			if domErr := s.checkACLDominanceWithPolicies(ctx, space, pr.targetPath, evs, policies, userDeptCache, false); domErr != nil {
				reason := fmt.Sprintf("引用的原件权限已收紧（%s），提案已自动作废以防越权泄密", targetPath)
				if _, uErr := s.pool.Exec(ctx, `
					UPDATE kb_proposals
					SET status = 'expired',
					    conflict_reason = $2,
					    updated_at = $3
					WHERE id = $1::uuid AND status IN ('pending', 'approved')
				`, pr.id, reason, now); uErr != nil {
					recordErr("expire_proposal", uErr)
				}
				if s.approvals != nil && pr.approvalID != "" {
					if _, dErr := s.approvals.Decide(ctx, pr.approvalID, decider, approvals.DecisionRejected, reason); dErr != nil && !errors.Is(dErr, approvals.ErrAlreadyDecided) && !errors.Is(dErr, approvals.ErrExpired) && !errors.Is(dErr, approvals.ErrNotFound) {
						recordErr("cancel_paired_approval", dErr)
					}
				}
			}
		}

		// 2. Check applied proposals referencing the tightened path.
		var appliedRows pgx.Rows
		if hasEvTable && normTarget != "" {
			appliedRows, err = s.pool.Query(ctx, `
				SELECT DISTINCT p.target_rel_path, p.evidence_uris
				FROM kb_proposals p
				WHERE p.space_id = $1::uuid
				  AND p.status = 'applied'
				  AND (
					  EXISTS (
						  SELECT 1 FROM kb_proposal_evidences e
						  WHERE e.proposal_id = p.id
						    AND (e.source_rel_path = $2 OR e.source_rel_path LIKE $3 ESCAPE '\')
					  )
					  OR NOT EXISTS (
						  SELECT 1 FROM kb_proposal_evidences e WHERE e.proposal_id = p.id
					  )
				  )
			`, space.ID, normTarget, prefixLike)
		} else {
			appliedRows, err = s.pool.Query(ctx, `
				SELECT DISTINCT target_rel_path, evidence_uris
				FROM kb_proposals
				WHERE space_id = $1::uuid AND status = 'applied'
			`, space.ID)
		}
		if err != nil {
			recordErr("query_applied_proposals", err)
		} else {
			type appliedRow struct {
				targetPath string
				evRaw      []byte
			}
			var applied []appliedRow
			for appliedRows.Next() {
				var ar appliedRow
				if scanErr := appliedRows.Scan(&ar.targetPath, &ar.evRaw); scanErr != nil {
					recordErr("scan_applied_proposal", scanErr)
					continue
				}
				applied = append(applied, ar)
			}
			appliedRows.Close()
			if err := appliedRows.Err(); err != nil {
				recordErr("iter_applied_proposals", err)
			}

			flaggedTargets := make(map[string]struct{})
			for _, ar := range applied {
				if _, done := flaggedTargets[ar.targetPath]; done {
					continue
				}
				var evs []EvidenceRef
				if uErr := json.Unmarshal(ar.evRaw, &evs); uErr != nil {
					recordErr("unmarshal_applied_evidence", uErr)
					continue
				}
				if len(evs) == 0 {
					continue
				}
				if domErr := s.checkACLDominanceWithPolicies(ctx, space, ar.targetPath, evs, policies, userDeptCache, false); domErr != nil {
					flaggedTargets[ar.targetPath] = struct{}{}
					reason := fmt.Sprintf("关联原件（%s）已被设为受限权限，请复核本页是否存在需脱敏内容", targetPath)
					if _, uErr := s.pool.Exec(ctx, `
						UPDATE kb_doc_governance g
						SET security_review_required = true,
						    security_review_reason = $3,
						    updated_at = $4
						FROM space_files sf
						WHERE g.file_id = sf.id
						  AND sf.space_id = $1::uuid
						  AND sf.rel_path = $2
						  AND sf.deleted_at IS NULL
					`, space.ID, ar.targetPath, reason, now); uErr != nil {
						recordErr("flag_applied_doc", uErr)
					}
				}
			}
		}
	}

	// 3. Also inspect directly washed living handbooks tracked via space_files.wash_metadata
	//    (files materialized without a proposal in non-enterprise spaces).
	if s.hasGovernanceTables(ctx) {
		var washRows pgx.Rows
		var wErr error
		if normTarget != "" {
			washRows, wErr = s.pool.Query(ctx, `
				SELECT id::text, rel_path, COALESCE(wash_metadata->>'source_rel_path', '')
				FROM space_files
				WHERE space_id = $1::uuid
				  AND deleted_at IS NULL
				  AND wash_metadata ? 'source_rel_path'
				  AND (
					  wash_metadata->>'source_rel_path' = $2
					  OR wash_metadata->>'source_rel_path' LIKE $3 ESCAPE '\'
				  )
			`, space.ID, normTarget, prefixLike)
		} else {
			washRows, wErr = s.pool.Query(ctx, `
				SELECT id::text, rel_path, COALESCE(wash_metadata->>'source_rel_path', '')
				FROM space_files
				WHERE space_id = $1::uuid
				  AND deleted_at IS NULL
				  AND wash_metadata ? 'source_rel_path'
			`, space.ID)
		}
		if wErr != nil {
			// Ignore undefined_column on pre-0004 schemas; record real DB failures.
			if !strings.Contains(wErr.Error(), "wash_metadata") {
				recordErr("query_washed_docs", wErr)
			}
		} else {
			type washedDoc struct {
				fileID        string
				targetRelPath string
				sourceRelPath string
			}
			var docs []washedDoc
			for washRows.Next() {
				var d washedDoc
				if scanErr := washRows.Scan(&d.fileID, &d.targetRelPath, &d.sourceRelPath); scanErr == nil && d.sourceRelPath != "" {
					docs = append(docs, d)
				}
			}
			washRows.Close()

			for _, d := range docs {
				targetNorm, tErr := sanitizeRelPath(d.targetRelPath, false)
				if tErr != nil {
					continue
				}
				targetRestricted := false
				for _, p := range policies {
					if p.Mode == ACLModeRestricted && policyCoversPath(p, targetNorm, false) {
						targetRestricted = true
						break
					}
				}
				var targetPrincipals []string
				if targetRestricted {
					_, targetPrincipals, _ = s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, targetNorm, policies, userDeptCache)
				}
				if domErr := s.checkSourcePathDominance(ctx, space, targetNorm, targetRestricted, targetPrincipals, d.sourceRelPath, policies, userDeptCache); domErr != nil {
					reason := fmt.Sprintf("关联原件（%s）已被设为受限权限，请复核本页是否存在需脱敏内容", targetPath)
					if _, uErr := s.pool.Exec(ctx, `
						INSERT INTO kb_doc_governance (file_id, space_id, security_review_required, security_review_reason, updated_at)
						VALUES ($1::uuid, $2::uuid, true, $3, $4)
						ON CONFLICT (file_id) DO UPDATE SET
							security_review_required = true,
							security_review_reason = EXCLUDED.security_review_reason,
							updated_at = EXCLUDED.updated_at
					`, d.fileID, space.ID, reason, now); uErr != nil {
						recordErr("flag_washed_doc", uErr)
					}
				}
			}
		}
	}

	return firstErr
}
