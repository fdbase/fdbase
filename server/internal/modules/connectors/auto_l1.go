package connectors

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// ApprovalPolicyAutoL1 identifies the controlled, four-guardrail low-risk auto-approval policy.
	ApprovalPolicyAutoL1 = "policy:auto_l1"

	// AutoL1MaxPayloadBytes enforces the hard 8 KiB payload ceiling for policy:auto_l1 writebacks.
	AutoL1MaxPayloadBytes = 8 << 10

	// AutoL1RateLimitPerMinute caps policy:auto_l1 writebacks per (space_id, user_id, connector_id).
	AutoL1RateLimitPerMinute = 10

	// AutoL1RateWindow is the sliding window duration for policy:auto_l1 rate limiting.
	AutoL1RateWindow = time.Minute
)

var (
	// autoL1HardAllowedOps is the immutable server-side allowlist of append-only low-risk
	// writeback operations permitted under policy:auto_l1.
	autoL1HardAllowedOps = map[string]bool{
		"add_comment": true,
	}

	autoL1ForbiddenPrefixes = []string{
		"update_",
		"transition_",
		"delete_",
		"batch_",
	}

	autoL1ForbiddenTriggerSources = map[string]bool{
		"public_channel":    true,
		"channel_public":    true,
		"scheduled":         true,
		"cron":              true,
		"job":               true,
		"timer":             true,
		"unattended":        true,
		"workflow_schedule": true,
		"background":        true,
		"system":            true,
	}
)

// IsAutoL1AllowedOperation reports whether op is permitted by the server-side hard-locked
// policy:auto_l1 append-only operation allowlist.
func IsAutoL1AllowedOperation(op string) bool {
	norm := strings.ToLower(strings.TrimSpace(op))
	if norm == "" {
		return false
	}
	for _, pfx := range autoL1ForbiddenPrefixes {
		if strings.HasPrefix(norm, pfx) {
			return false
		}
	}
	return autoL1HardAllowedOps[norm]
}

func validateAutoApproveOperations(ops []string) error {
	for _, op := range ops {
		if !IsAutoL1AllowedOperation(op) {
			return fmt.Errorf("%w: operation %q cannot be enabled for %s (only append-only safe operations such as add_comment are permitted)", ErrAutoApproveDenied, op, ApprovalPolicyAutoL1)
		}
	}
	return nil
}

// issueAutoL1Approval enforces all 4 hard guardrails for policy:auto_l1 and persists a real
// approved record via L1 core/approvals (plus audit_logs) before returning its UUID.
func (s *Service) issueAutoL1Approval(
	ctx context.Context,
	src *ConnectorSource,
	in extsdk.WritebackEnqueueInput,
	verifier ApprovalVerifier,
) (approvalID string, scrubbedPayload map[string]any, err error) {
	operation := strings.TrimSpace(in.Operation)

	// Guardrail 1: Hard-locked append-only operation allowlist + explicit connector opt-in.
	if !IsAutoL1AllowedOperation(operation) {
		return "", nil, fmt.Errorf("%w: operation %q is blocked by server-side %s allowlist", ErrAutoApproveDenied, operation, ApprovalPolicyAutoL1)
	}
	if !slices.Contains(src.AutoApproveOperations, operation) {
		return "", nil, fmt.Errorf("%w: connector %q has not enabled %q in auto_approve_operations", ErrAutoApproveDenied, src.Slug, operation)
	}

	// Guardrail 2: Explicitly reject public #channel sources and unattended/scheduled triggers.
	// Inspect both explicit input fields AND extsdk.PrincipalFromContext(ctx) as defense-in-depth
	// so internal callers cannot accidentally omit channel context and bypass the guard.
	actorID := strings.TrimSpace(in.ActorID)
	if actorID == "" {
		return "", nil, fmt.Errorf("%w: %s requires an authenticated human actor_id (unattended triggers rejected)", ErrAutoApproveDenied, ApprovalPolicyAutoL1)
	}
	if strings.EqualFold(strings.TrimSpace(in.PrincipalRole), "channel_public") {
		return "", nil, fmt.Errorf("%w: %s is forbidden in public #channel context", ErrAutoApproveDenied, ApprovalPolicyAutoL1)
	}
	chanVis := strings.ToLower(strings.TrimSpace(in.ChannelVisibility))
	if chanVis == "space" || chanVis == "public" || chanVis == "public_channel" {
		return "", nil, fmt.Errorf("%w: %s is forbidden for public #channel visibility %q", ErrAutoApproveDenied, ApprovalPolicyAutoL1, in.ChannelVisibility)
	}
	trigSrc := strings.ToLower(strings.TrimSpace(in.TriggerSource))
	if trigSrc != "" && autoL1ForbiddenTriggerSources[trigSrc] {
		return "", nil, fmt.Errorf("%w: %s is forbidden for trigger source %q", ErrAutoApproveDenied, ApprovalPolicyAutoL1, in.TriggerSource)
	}
	if ctxP, ok := extsdk.PrincipalFromContext(ctx); ok {
		if err := rejectPublicChannelContextPrincipal(ctxP); err != nil {
			return "", nil, err
		}
	}

	// Guardrail 3: Mandatory scrubSecrets + <= 8 KiB payload cap + <= 10 req/min per (space, user, connector).
	var secrets map[string]string
	if src.HasSecrets {
		dec, decErr := s.decryptSecrets(ctx, src.OrgID, src.ID)
		if decErr == nil {
			secrets = dec
			defer extsdk.ClearSecrets(secrets)
		}
	}
	rawPayload := in.Payload
	if rawPayload == nil {
		rawPayload = map[string]any{}
	}
	scrubbedPayload = extsdk.ScrubSecretMap(rawPayload, secrets)
	scrubbedJSON, mErr := json.Marshal(scrubbedPayload)
	if mErr != nil {
		return "", nil, fmt.Errorf("%w: marshal scrubbed payload: %v", ErrInvalidInput, mErr)
	}
	if len(scrubbedJSON) > AutoL1MaxPayloadBytes {
		return "", nil, fmt.Errorf("%w: payload size %d bytes exceeds %d byte limit for %s", ErrAutoApprovePayloadTooLarge, len(scrubbedJSON), AutoL1MaxPayloadBytes, ApprovalPolicyAutoL1)
	}
	if !s.allowAutoL1Rate(src.SpaceID, actorID, src.ID) {
		return "", nil, fmt.Errorf("%w: %s exceeded %d req/min for (space=%s, user=%s, connector=%s)", ErrAutoApproveRateLimited, ApprovalPolicyAutoL1, AutoL1RateLimitPerMinute, src.SpaceID, actorID, src.ID)
	}

	// Guardrail 4: Persist a real core/approvals record (status='approved', decided_by='policy:auto_l1')
	// and immutable audit_logs entry via L1 core/approvals.
	issuer, ok := verifier.(AutoApprovalIssuer)
	if !ok || issuer == nil {
		return "", nil, fmt.Errorf("%w: auto-approval issuer unavailable", ErrApprovalRequired)
	}

	boundPayload, _ := json.Marshal(map[string]any{
		"connector_id":    src.ID,
		"connector_slug":  src.Slug,
		"operation":       operation,
		"idempotency_key": strings.TrimSpace(in.IdempotencyKey),
		"policy":          ApprovalPolicyAutoL1,
		"decided_by":      ApprovalPolicyAutoL1,
	})
	ctxSummary, _ := json.Marshal(map[string]any{
		"title":          fmt.Sprintf("Auto-L1 writeback %s on %s", operation, src.Slug),
		"policy":         ApprovalPolicyAutoL1,
		"decided_by":     ApprovalPolicyAutoL1,
		"connector_slug": src.Slug,
		"operation":      operation,
	})

	var requestedByUUID string
	if _, parseErr := uuid.Parse(actorID); parseErr == nil {
		requestedByUUID = actorID
	}

	created, cErr := issuer.Create(ctx, approvals.CreateInput{
		OrgID:          src.OrgID,
		SpaceID:        src.SpaceID,
		SpaceSlug:      strings.TrimSpace(in.SpaceSlug),
		Kind:           "ext.connectors.writeback",
		ContextSummary: ctxSummary,
		Payload:        boundPayload,
		RequestedBy:    requestedByUUID,
		ActorType:      "user",
		ActorID:        actorID,
	})
	if cErr != nil {
		return "", nil, fmt.Errorf("%w: create %s approval record: %v", ErrApprovalRequired, ApprovalPolicyAutoL1, cErr)
	}

	decided, dErr := issuer.Decide(ctx, created.ID, ApprovalPolicyAutoL1, approvals.DecisionApproved, ApprovalPolicyAutoL1)
	if dErr != nil {
		return "", nil, fmt.Errorf("%w: decide %s approval record: %v", ErrApprovalNotApproved, ApprovalPolicyAutoL1, dErr)
	}
	return decided.ID, scrubbedPayload, nil
}

func rejectPublicChannelContextPrincipal(p extsdk.Principal) error {
	if strings.EqualFold(strings.TrimSpace(p.Role), "channel_public") ||
		strings.HasPrefix(strings.ToLower(strings.TrimSpace(p.UserID)), "space:") {
		return fmt.Errorf("%w: %s is forbidden for channel_public context principal", ErrAutoApproveDenied, ApprovalPolicyAutoL1)
	}
	for _, key := range []string{"visibility", "channel_visibility", "conversation_visibility"} {
		if raw, ok := p.Attr(key); ok {
			if s, ok := raw.(string); ok {
				vis := strings.ToLower(strings.TrimSpace(s))
				if vis == "space" || vis == "public" || vis == "public_channel" {
					return fmt.Errorf("%w: %s is forbidden for public #channel context attr %s=%q", ErrAutoApproveDenied, ApprovalPolicyAutoL1, key, s)
				}
			}
		}
	}
	if raw, ok := p.Attr("public_channel"); ok {
		if b, ok := raw.(bool); ok && b {
			return fmt.Errorf("%w: %s is forbidden for public_channel context principal", ErrAutoApproveDenied, ApprovalPolicyAutoL1)
		}
	}
	if raw, ok := p.Attr("trigger_source"); ok {
		if s, ok := raw.(string); ok && autoL1ForbiddenTriggerSources[strings.ToLower(strings.TrimSpace(s))] {
			return fmt.Errorf("%w: %s is forbidden for context trigger_source %q", ErrAutoApproveDenied, ApprovalPolicyAutoL1, s)
		}
	}
	return nil
}

func (s *Service) allowAutoL1Rate(spaceID, userID, connectorID string) bool {
	now := s.now()
	cutoff := now.Add(-AutoL1RateWindow)
	key := strings.TrimSpace(spaceID) + "|" + strings.TrimSpace(userID) + "|" + strings.TrimSpace(connectorID)

	s.autoL1RateMu.Lock()
	defer s.autoL1RateMu.Unlock()
	if s.autoL1RateHits == nil {
		s.autoL1RateHits = make(map[string][]time.Time)
	}
	existing := s.autoL1RateHits[key]
	pruned := existing[:0]
	for _, ts := range existing {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}
	if len(pruned) >= AutoL1RateLimitPerMinute {
		s.autoL1RateHits[key] = pruned
		return false
	}
	pruned = append(pruned, now)
	s.autoL1RateHits[key] = pruned
	return true
}
