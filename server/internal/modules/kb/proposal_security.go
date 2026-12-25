package kb

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"strings"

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

// DetectPromptInjection deterministically scans external document/proposal text for indirect
// prompt injection signals (ADR-0007 S5). Zero LLM involvement; fail-safe pattern matching.
func DetectPromptInjection(texts ...string) (bool, []string) {
	seen := make(map[string]struct{})
	var signals []string
	for _, raw := range texts {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		for _, r := range promptInjectionRules {
			if r.re.MatchString(raw) {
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
// enforcing Fail-Closed RiskHigh whenever ContextSummary omits a valid risk_level (ADR-0007 S2).
func ProposalRiskClassifier() approvals.RiskClassifier {
	return func(req approvals.ApprovalRequest) (string, bool) {
		if req.Kind != ApprovalKindProposalApply {
			return "", false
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
	policies, err := s.loadSpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return nil, 0, err
	}
	if len(policies) == 0 {
		return entries, 0, nil
	}

	targetNorm, err := sanitizeRelPath(targetRelPath, false)
	if err != nil {
		// Try folder path fallback if targetRelPath is a folder path.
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
			// Public source is visible to the entire space, hence dominates any restricted target in the same space.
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
// or wash commit:
//   - Every evidence URI must belong to the same space (cross-space references rejected fail-closed).
//   - If targetRelPath is public, NO evidence source may be covered by any mode='restricted' policy.
//   - If targetRelPath is restricted, every evidence source must satisfy AllowedSet(target) ⊆ AllowedSet(source).
//   - If an evidence ref specifies a SHA-256, it is verified against space_files / space_file_versions.
func (s *VFSService) CheckACLDominance(ctx context.Context, spaceID, targetRelPath string, evidence []EvidenceRef) error {
	if len(evidence) == 0 {
		return nil
	}
	space, err := s.lookupSpaceByID(ctx, spaceID)
	if err != nil {
		return err
	}
	targetNorm, err := sanitizeRelPath(targetRelPath, false)
	if err != nil {
		return err
	}
	policies, err := s.loadSpaceRestrictedPolicies(ctx, space.ID)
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
	userDeptCache := s.preloadPolicyUserDepartments(ctx, space.OrgID, policies)
	var targetPrincipals []string
	if targetRestricted {
		_, targetPrincipals, err = s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, targetNorm, policies, userDeptCache)
		if err != nil {
			return err
		}
	}

	for _, ev := range evidence {
		srcPath, resolveErr := s.resolveAndVerifyEvidenceRef(ctx, space, ev)
		if resolveErr != nil {
			return resolveErr
		}
		if srcPath == "" {
			continue
		}
		if !targetRestricted {
			// Public target: any restricted source is strictly forbidden (DECISIONS #20 + S1).
			if _, aclErr := s.EnforcePublicChannelPathACL(ctx, space.ID, srcPath, false, ACLPermRead); aclErr != nil {
				return fmt.Errorf("%w: restricted source %q cannot be compiled into public target %q", ErrACLForbidden, srcPath, targetNorm)
			}
			continue
		}
		// Restricted target: AllowedSet(target) ⊆ AllowedSet(source).
		_, srcPrincipals, pErr := s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, srcPath, policies, userDeptCache)
		if pErr != nil {
			return pErr
		}
		if !s.principalSetDominates(ctx, space.OrgID, space.ID, targetPrincipals, srcPrincipals, userDeptCache) {
			return fmt.Errorf("%w: source %q ACL does not dominate target %q ACL", ErrACLForbidden, srcPath, targetNorm)
		}
	}
	return nil
}

// resolveAndVerifyEvidenceRef checks URI format, space ownership, file existence, and optional SHA-256.
func (s *VFSService) resolveAndVerifyEvidenceRef(ctx context.Context, space spaceRecord, ev EvidenceRef) (string, error) {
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
		// Non-KB/VFS resource references (e.g. conversation thread capture) do not map to space_files.
		if parsed.Provider != "kb" && parsed.Provider != "vfs" {
			return "", nil
		}
		if meta, ok := s.LookupSpaceFile(ctx, space.ID, parsed.ResourceID); ok && meta != nil {
			resolvedFile = &SpaceFile{
				ID:      meta.ID,
				SpaceID: space.ID,
				RelPath: meta.RelPath,
				SHA256:  meta.SHA256,
			}
			relPath = meta.RelPath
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
			// Fallback: treat ResourceID as relative path if not UUID.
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
			relPath = sf.RelPath
		}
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
	}

	if resolvedFile != nil && expectedSHA != "" && !strings.EqualFold(resolvedFile.SHA256, expectedSHA) {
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
			// Source is open to the entire space -> dominates any subset in the space.
			return true
		}
		srcSet[p] = struct{}{}
	}
	if len(targetPrincipals) == 0 {
		// Nobody can access target -> vacuously dominated.
		return true
	}
	for _, tp := range targetPrincipals {
		if tp == spacePrincipal {
			// Target is open to entire space, but source is restricted (we already returned true if source had spacePrincipal).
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
//  1. Automatically expires all pending proposals whose evidence_uris violate the tightened ACL.
//  2. Flags published/applied wider-scope documents referencing the tightened path with
//     security_review_required=true so KbHealthPanel displays a red desensitization alert.
func (s *VFSService) OnACLPolicyTightened(ctx context.Context, space spaceRecord, targetKind, targetPath, actorID string) error {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return nil
	}
	now := s.now()

	// 1. Re-check all pending proposals in this space for S1 ACL dominance.
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, target_rel_path, evidence_uris, COALESCE(approval_id::text, '')
		FROM kb_proposals
		WHERE space_id = $1::uuid AND status = 'pending'
	`, space.ID)
	if err != nil {
		return fmt.Errorf("kb: query pending proposals on acl tighten: %w", err)
	}
	type pendingRow struct {
		id         string
		targetPath string
		evRaw      []byte
		approvalID string
	}
	var pending []pendingRow
	for rows.Next() {
		var r pendingRow
		if scanErr := rows.Scan(&r.id, &r.targetPath, &r.evRaw, &r.approvalID); scanErr == nil {
			pending = append(pending, r)
		}
	}
	rows.Close()

	for _, pr := range pending {
		var evs []EvidenceRef
		_ = json.Unmarshal(pr.evRaw, &evs)
		if len(evs) == 0 {
			continue
		}
		if domErr := s.CheckACLDominance(ctx, space.ID, pr.targetPath, evs); domErr != nil {
			reason := fmt.Sprintf("引用的原件权限已收紧（%s），提案已自动作废以防越权泄密", targetPath)
			_, _ = s.pool.Exec(ctx, `
				UPDATE kb_proposals
				SET status = 'expired',
				    conflict_reason = $2,
				    updated_at = $3
				WHERE id = $1::uuid AND status = 'pending'
			`, pr.id, reason, now)
			if s.approvals != nil && pr.approvalID != "" {
				decider := strings.TrimSpace(actorID)
				if decider == "" {
					decider = "system:acl-guard"
				}
				_, _ = s.approvals.Decide(ctx, pr.approvalID, decider, approvals.DecisionRejected, reason)
			}
		}
	}

	// 2. Check already-applied proposals in this space: if a wider-scope doc previously compiled
	//    from a now-restricted source, flag security_review_required=true on kb_doc_governance.
	appliedRows, err := s.pool.Query(ctx, `
		SELECT DISTINCT target_rel_path, evidence_uris
		FROM kb_proposals
		WHERE space_id = $1::uuid AND status = 'applied'
	`, space.ID)
	if err != nil {
		return nil
	}
	type appliedRow struct {
		targetPath string
		evRaw      []byte
	}
	var applied []appliedRow
	for appliedRows.Next() {
		var ar appliedRow
		if scanErr := appliedRows.Scan(&ar.targetPath, &ar.evRaw); scanErr == nil {
			applied = append(applied, ar)
		}
	}
	appliedRows.Close()

	flaggedTargets := make(map[string]struct{})
	for _, ar := range applied {
		if _, done := flaggedTargets[ar.targetPath]; done {
			continue
		}
		var evs []EvidenceRef
		_ = json.Unmarshal(ar.evRaw, &evs)
		if len(evs) == 0 {
			continue
		}
		if domErr := s.CheckACLDominance(ctx, space.ID, ar.targetPath, evs); domErr != nil {
			flaggedTargets[ar.targetPath] = struct{}{}
			reason := fmt.Sprintf("关联原件（%s）已被设为受限权限，请复核本页是否存在需脱敏内容", targetPath)
			_, _ = s.pool.Exec(ctx, `
				UPDATE kb_doc_governance g
				SET security_review_required = true,
				    security_review_reason = $3,
				    updated_at = $4
				FROM space_files sf
				WHERE g.file_id = sf.id
				  AND sf.space_id = $1::uuid
				  AND sf.rel_path = $2
				  AND sf.deleted_at IS NULL
			`, space.ID, ar.targetPath, reason, now)
		}
	}
	return nil
}
