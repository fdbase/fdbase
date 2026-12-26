package wire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// SetEventPublisher configures (or clears when nil) the host callback receiving validated
// plugin -> host `event.publish` domain events.
func (h *Hub) SetEventPublisher(fn func(ctx context.Context, pluginSlug string, evt *extsdk.DomainEvent) error) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.eventPublisher = fn
	h.mu.Unlock()
}

// SetApprovalCreator configures (or clears when nil) the host callback that persists
// L1 `core/approvals` requests for plugin -> host `approval.create`.
func (h *Hub) SetApprovalCreator(fn func(ctx context.Context, pluginSlug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error)) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.approvalCreator = fn
	h.mu.Unlock()
}

// --- 1. Plugin -> Host `event.publish` (manifest `events.emits` whitelist + <= 7,500 B + anti-reserved) ---

func isHostReservedPublishType(eventType string) bool {
	t := strings.ToLower(strings.TrimSpace(eventType))
	if extruntime.IsReservedEventPattern(t) {
		return true
	}
	if strings.HasPrefix(t, "fdbase.core.") ||
		strings.HasPrefix(t, "system.") ||
		t == "space.deleted" ||
		t == "space.archived" ||
		t == "space.lifecycle" ||
		strings.HasPrefix(t, "space.lifecycle.") ||
		strings.HasPrefix(t, "ontology.") {
		return true
	}
	return false
}

func collectEventEmits(params *RegisterParams) []string {
	if params == nil {
		return nil
	}
	if params.Manifest != nil && params.Manifest.Events != nil {
		return params.Manifest.Events.Emits
	}
	return nil
}

func isAllowedPluginEmit(meta *RegisterParams, eventType string) bool {
	target := strings.TrimSpace(eventType)
	if target == "" {
		return false
	}
	for _, allowed := range collectEventEmits(meta) {
		if strings.TrimSpace(allowed) == target {
			return true
		}
	}
	return false
}

func (h *Hub) handleEventPublish(ctx context.Context, peer *Peer, rawParams json.RawMessage) (json.RawMessage, []AttachmentRef, error) {
	if peer == nil {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before publishing events"}
	}
	slug := strings.TrimSpace(peer.PluginSlug())
	if slug == "" {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before publishing events"}
	}

	var env EventPublishParams
	trimmed := bytes.TrimSpace(rawParams)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "event.publish requires request payload"}
	}
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "invalid event.publish params"}
	}
	req := env.Request
	if strings.TrimSpace(req.Type) == "" {
		// Also accept flat EventPublishRequest envelope for wire flexibility.
		var flat extsdk.EventPublishRequest
		if err := json.Unmarshal(trimmed, &flat); err == nil && strings.TrimSpace(flat.Type) != "" {
			req = flat
		}
	}
	req.Type = strings.TrimSpace(req.Type)

	if err := req.Validate(); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	if isHostReservedPublishType(req.Type) {
		return nil, nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("event.publish forbids host-reserved event type %q", req.Type),
		}
	}

	h.mu.RLock()
	closed := h.closed
	isActive := h.peers[slug] == peer
	meta := h.peerMeta[peer]
	binding := h.binding
	pubFn := h.eventPublisher
	h.mu.RUnlock()

	if closed {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
	}
	if !isActive {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "unregistered peer cannot publish events"}
	}
	if !isAllowedPluginEmit(meta, req.Type) {
		return nil, nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("event.publish rejected: event type %q is not declared in plugin %q manifest events.emits", req.Type, slug),
		}
	}

	var dataBytes json.RawMessage
	if len(bytes.TrimSpace(req.Data)) > 0 {
		dataBytes = append(json.RawMessage(nil), bytes.TrimSpace(req.Data)...)
	} else {
		dataBytes = json.RawMessage(`{}`)
	}
	if len(dataBytes) > extsdk.MaxWireEventPayloadBytes {
		return nil, nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("event.publish payload size %d exceeds max %d bytes", len(dataBytes), extsdk.MaxWireEventPayloadBytes),
		}
	}

	eventID := strings.TrimSpace(req.ID)
	if eventID == "" {
		eventID = uuid.NewString()
	}
	now := time.Now().UTC()
	evt := &extsdk.DomainEvent{
		SpecVersion:     extsdk.CloudEventsSpecVersion,
		ID:              eventID,
		Type:            req.Type,
		Source:          "ext:" + slug,
		DataContentType: "application/json",
		OrgID:           strings.TrimSpace(req.OrgID),
		SpaceID:         strings.TrimSpace(req.SpaceID),
		SubjectURI:      strings.TrimSpace(req.SubjectURI),
		Subject:         strings.TrimSpace(req.SubjectURI),
		OccurredAt:      now,
		Time:            &now,
		Data:            dataBytes,
	}
	if err := evt.Validate(); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	// Verify total serialized event envelope stays within PostgreSQL NOTIFY safe budget.
	if encoded, mErr := json.Marshal(evt); mErr == nil && len(encoded) > extsdk.MaxWireEventPayloadBytes {
		return nil, nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("event.publish serialized event size %d exceeds max %d bytes", len(encoded), extsdk.MaxWireEventPayloadBytes),
		}
	}

	var delivered bool
	if binding != nil && binding.container != nil && binding.container.Events() != nil {
		delivered = true
		if err := binding.container.Events().Publish(ctx, evt); err != nil {
			return nil, nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("publish event failed: %v", err)}
		}
	}
	if pubFn != nil {
		delivered = true
		if err := pubFn(ctx, slug, evt); err != nil {
			return nil, nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("publish event failed: %v", err)}
		}
	}
	if !delivered {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "host event publisher is not configured"}
	}

	res, err := json.Marshal(extsdk.EventPublishResponse{
		Accepted: true,
		EventID:  eventID,
	})
	return res, nil, err
}

// --- 2. Plugin -> Host `approval.create` + Targeted Host -> Plugin `approval.decided` ---

// isAllowedPluginApprovalKind enforces that an out-of-process plugin may only create approvals
// under its own plugin namespace (e.g. `<slug>:<op>`, `ext:<slug>:<op>`, `ext.<slug>:<op>`,
// or `ext.<trimmed-slug>:<op>` for `ext-*` slugs) and NEVER under host-reserved kinds.
func isAllowedPluginApprovalKind(slug, kind string) bool {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" || strings.ContainsAny(k, "* \t\r\n") {
		return false
	}
	if strings.HasPrefix(k, "core.") || strings.HasPrefix(k, "core:") ||
		strings.HasPrefix(k, "approval.") || strings.HasPrefix(k, "approval:") ||
		strings.HasPrefix(k, "ontology.") || strings.HasPrefix(k, "ontology:") ||
		strings.HasPrefix(k, "system.") || strings.HasPrefix(k, "system:") {
		return false
	}

	prefixes := []string{
		slug + ":",
		"ext:" + slug + ":",
		"ext." + slug + ":",
	}
	if strings.HasPrefix(slug, "ext-") && len(slug) > len("ext-") {
		short := strings.TrimPrefix(slug, "ext-")
		prefixes = append(prefixes, "ext."+short+":")
	}
	for _, pfx := range prefixes {
		if strings.HasPrefix(k, pfx) {
			op := k[len(pfx):]
			if extsdk.IsValidOntologyIdent(op) {
				return true
			}
		}
	}
	return false
}

func (h *Hub) handleApprovalCreate(ctx context.Context, peer *Peer, rawParams json.RawMessage) (json.RawMessage, []AttachmentRef, error) {
	if peer == nil {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before creating approvals"}
	}
	slug := strings.TrimSpace(peer.PluginSlug())
	if slug == "" {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before creating approvals"}
	}

	var env ApprovalCreateParams
	trimmed := bytes.TrimSpace(rawParams)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "approval.create requires request payload"}
	}
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "invalid approval.create params"}
	}
	req := env.Request
	if strings.TrimSpace(req.Kind) == "" {
		var flat extsdk.ApprovalCreateRequest
		if err := json.Unmarshal(trimmed, &flat); err == nil && strings.TrimSpace(flat.Kind) != "" {
			req = flat
		}
	}
	req.Kind = strings.TrimSpace(req.Kind)
	if req.RiskLevel == "" {
		req.RiskLevel = extsdk.RiskL2
	}
	if err := req.Validate(); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	if !isAllowedPluginApprovalKind(slug, req.Kind) {
		return nil, nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("approval.create kind %q is outside plugin %q allowed namespace", req.Kind, slug),
		}
	}
	req.Principal = cloneForwardedPrincipal(req.Principal)

	h.mu.RLock()
	closed := h.closed
	isActive := h.peers[slug] == peer
	creator := h.approvalCreator
	h.mu.RUnlock()

	if closed {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
	}
	if !isActive {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "unregistered peer cannot create approvals"}
	}
	if creator == nil {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "host approval creator is not configured"}
	}

	resp, err := creator(ctx, slug, req)
	if err != nil {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	if resp == nil || strings.TrimSpace(resp.ApprovalID) == "" {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "host approval creator returned empty approval_id"}
	}

	orgID := strings.TrimSpace(req.OrgID)
	if orgID == "" {
		orgID = strings.TrimSpace(req.Principal.OrgID)
	}
	h.mu.Lock()
	if h.approvalOwners == nil {
		h.approvalOwners = make(map[string]string)
	}
	h.approvalOwners[resp.ApprovalID] = slug
	if orgID != "" {
		if h.approvalOrgs == nil {
			h.approvalOrgs = make(map[string]string)
		}
		h.approvalOrgs[resp.ApprovalID] = orgID
	}
	h.mu.Unlock()

	out, err := json.Marshal(resp)
	return out, nil, err
}

// ApprovalOwner returns the originating plugin slug for a wire-created approvalID, if tracked.
func (h *Hub) ApprovalOwner(approvalID string) (string, bool) {
	if h == nil {
		return "", false
	}
	h.mu.RLock()
	slug, ok := h.approvalOwners[strings.TrimSpace(approvalID)]
	h.mu.RUnlock()
	return slug, ok
}

// SetApprovalOwnerResolver installs a persistent fallback resolver (e.g. querying PG
// approval_requests.context_summary->>'plugin_slug') for approval.decided routing after restarts or HA failover.
func (h *Hub) SetApprovalOwnerResolver(fn func(ctx context.Context, approvalID string) (pluginSlug string, orgID string, ok bool)) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.approvalOwnerResolver = fn
	h.mu.Unlock()
}

// SetApprovalDecidedEnqueuer installs a durable retry/HA outbox handler invoked when the target
// plugin peer is offline during approval.decided dispatch.
func (h *Hub) SetApprovalDecidedEnqueuer(fn func(ctx context.Context, pluginSlug string, note extsdk.ApprovalDecidedNotification) error) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.approvalDecidedEnqueuer = fn
	h.mu.Unlock()
}

// HandlesApprovalKind implements extsdk.ApprovalHook for targeted wire approval callbacks.
// Only non-reserved plugin-scoped approval kinds are candidates; exact ownership by approvalID
// is strictly enforced inside OnApprovalDecided / DispatchApprovalDecided.
func (h *Hub) HandlesApprovalKind(kind string) bool {
	if h == nil {
		return false
	}
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" || strings.HasPrefix(k, "ontology.") || strings.HasPrefix(k, "core.") || strings.HasPrefix(k, "approval.") {
		return false
	}
	h.mu.RLock()
	canRoute := len(h.approvalOwners) > 0 || h.approvalOwnerResolver != nil
	h.mu.RUnlock()
	return canRoute
}

// OnApprovalDecided implements extsdk.ApprovalHook by routing terminal L1 approval decisions
// strictly to the originating plugin via `approval.decided` (never broadcast).
func (h *Hub) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	return h.DispatchApprovalDecided(ctx, evt)
}

// DispatchApprovalDecided pushes an `approval.decided` RPC ONLY to the plugin that originated
// evt.ApprovalID via `approval.create`. When the in-memory ownership cache misses (after host
// restart or cross-replica HA failover), falls back to ApprovalOwnerResolver (PG context_summary).
// When the target peer is offline, queues locally for immediate reconnect flush and delegates to
// ApprovalDecidedEnqueuer (PG outbox / ha.ControlBus) for durable HA delivery.
func (h *Hub) DispatchApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if h == nil {
		return nil
	}
	approvalID := strings.TrimSpace(evt.ApprovalID)
	if approvalID == "" {
		return nil
	}

	h.mu.RLock()
	ownerSlug, ok := h.approvalOwners[approvalID]
	orgID := h.approvalOrgs[approvalID]
	resolver := h.approvalOwnerResolver
	enqueuer := h.approvalDecidedEnqueuer
	h.mu.RUnlock()

	if (!ok || ownerSlug == "") && resolver != nil {
		if resolvedSlug, resolvedOrg, found := resolver(ctx, approvalID); found && strings.TrimSpace(resolvedSlug) != "" {
			ownerSlug = strings.TrimSpace(resolvedSlug)
			if orgID == "" {
				orgID = strings.TrimSpace(resolvedOrg)
			}
			ok = true
		}
	}
	if !ok || ownerSlug == "" {
		return nil
	}

	decidedAt := evt.DecidedAt
	if decidedAt.IsZero() {
		decidedAt = time.Now().UTC()
	}
	note := extsdk.ApprovalDecidedNotification{
		ApprovalID: approvalID,
		Kind:       strings.TrimSpace(evt.Kind),
		OrgID:      orgID,
		SpaceID:    strings.TrimSpace(evt.SpaceID),
		SubjectURI: strings.TrimSpace(evt.SubjectURI),
		Status:     strings.TrimSpace(evt.Status),
		DecidedBy:  strings.TrimSpace(evt.ActorID),
		DecidedAt:  decidedAt,
	}

	err := h.DeliverApprovalNotification(ctx, ownerSlug, note)
	if err == nil {
		h.mu.Lock()
		delete(h.approvalOwners, approvalID)
		delete(h.approvalOrgs, approvalID)
		h.mu.Unlock()
		return nil
	}
	if errors.Is(err, ErrPluginOffline) || errors.Is(err, ErrPeerClosed) {
		h.enqueuePendingApproval(ownerSlug, note)
		if enqueuer != nil {
			if enqErr := enqueuer(ctx, ownerSlug, note); enqErr == nil {
				return nil
			}
		}
	}
	return err
}

// DeliverApprovalNotification delivers a pre-resolved approval.decided notification directly
// to pluginSlug if connected on this node, returning ErrPluginOffline if not connected locally.
func (h *Hub) DeliverApprovalNotification(ctx context.Context, pluginSlug string, note extsdk.ApprovalDecidedNotification) error {
	if h == nil {
		return nil
	}
	slug := strings.TrimSpace(pluginSlug)
	if slug == "" || strings.TrimSpace(note.ApprovalID) == "" {
		return nil
	}
	h.mu.RLock()
	peer := h.peers[slug]
	h.mu.RUnlock()
	if peer == nil || peer.IsClosed() {
		return fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	payload, err := json.Marshal(ApprovalDecidedParams{Notification: note})
	if err != nil {
		return fmt.Errorf("wire: marshal approval.decided: %w", err)
	}
	if _, _, err := peer.Call(ctx, MethodApprovalDecided, payload); err != nil {
		return err
	}
	h.removePendingApproval(slug, note.ApprovalID)
	return nil
}

const maxPendingApprovalsPerPlugin = 256

func (h *Hub) enqueuePendingApproval(slug string, note extsdk.ApprovalDecidedNotification) {
	if h == nil || slug == "" || note.ApprovalID == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pendingApprovals == nil {
		h.pendingApprovals = make(map[string][]extsdk.ApprovalDecidedNotification)
	}
	list := h.pendingApprovals[slug]
	for _, existing := range list {
		if existing.ApprovalID == note.ApprovalID {
			return
		}
	}
	if len(list) >= maxPendingApprovalsPerPlugin {
		list = append([]extsdk.ApprovalDecidedNotification(nil), list[1:]...)
	}
	h.pendingApprovals[slug] = append(list, note)
}

func (h *Hub) removePendingApproval(slug, approvalID string) {
	if h == nil || slug == "" || approvalID == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	list := h.pendingApprovals[slug]
	if len(list) == 0 {
		return
	}
	kept := list[:0]
	for _, n := range list {
		if n.ApprovalID != approvalID {
			kept = append(kept, n)
		}
	}
	if len(kept) == 0 {
		delete(h.pendingApprovals, slug)
	} else {
		h.pendingApprovals[slug] = kept
	}
}

func (h *Hub) flushPendingApprovals(slug string, peer *Peer) {
	if h == nil || peer == nil || slug == "" {
		return
	}
	h.mu.RLock()
	raw := h.pendingApprovals[slug]
	if len(raw) == 0 {
		h.mu.RUnlock()
		return
	}
	notes := make([]extsdk.ApprovalDecidedNotification, len(raw))
	copy(notes, raw)
	h.mu.RUnlock()

	for _, note := range notes {
		if peer.IsClosed() {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		payload, err := json.Marshal(ApprovalDecidedParams{Notification: note})
		if err == nil {
			if _, _, callErr := peer.Call(ctx, MethodApprovalDecided, payload); callErr == nil {
				h.removePendingApproval(slug, note.ApprovalID)
				h.mu.Lock()
				delete(h.approvalOwners, note.ApprovalID)
				delete(h.approvalOrgs, note.ApprovalID)
				h.mu.Unlock()
			}
		}
		cancel()
	}
}

// --- 3. Host -> Plugin Targeted `space.lifecycle` Cleanup Notifications ---

// SpaceDeleteHookName implements extsdk.SpaceDeleteHook so Hub automatically dispatches
// `space.lifecycle` (`space.deleted`) to registered plugins when a space is destroyed.
func (h *Hub) SpaceDeleteHookName() string {
	return fmt.Sprintf("wire.space_lifecycle.%p", h)
}

// OnSpaceDelete implements extsdk.SpaceDeleteHook by notifying registered plugins via `space.lifecycle`.
func (h *Hub) OnSpaceDelete(ctx context.Context, spaceID, orgID string) error {
	if strings.TrimSpace(spaceID) == "" {
		return nil
	}
	return h.DispatchSpaceLifecycle(ctx, extsdk.SpaceLifecycleEvent{
		Action:     extsdk.SpaceLifecycleDeleted,
		OrgID:      strings.TrimSpace(orgID),
		SpaceID:    strings.TrimSpace(spaceID),
		OccurredAt: time.Now().UTC(),
	})
}

// DispatchSpaceLifecycle sends a `space.lifecycle` notification (`space.archived` or `space.deleted`)
// to every currently registered plugin that advertised `space.lifecycle` capability.
func (h *Hub) DispatchSpaceLifecycle(ctx context.Context, evt extsdk.SpaceLifecycleEvent) error {
	if h == nil {
		return nil
	}
	if err := evt.Validate(); err != nil {
		return fmt.Errorf("wire: invalid space.lifecycle event: %w", err)
	}
	if evt.OccurredAt.IsZero() {
		evt.OccurredAt = time.Now().UTC()
	}

	type target struct {
		slug string
		peer *Peer
	}
	h.mu.RLock()
	targets := make([]target, 0, len(h.peers))
	for slug, p := range h.peers {
		if p == nil {
			continue
		}
		meta := h.peerMeta[p]
		if hasCapTag(meta, MethodSpaceLifecycle) {
			targets = append(targets, target{slug: slug, peer: p})
		}
	}
	h.mu.RUnlock()

	if len(targets) == 0 {
		return nil
	}
	payload, err := json.Marshal(SpaceLifecycleParams{Event: evt})
	if err != nil {
		return fmt.Errorf("wire: marshal space.lifecycle: %w", err)
	}
	var errs []error
	for _, t := range targets {
		if _, _, err := t.peer.Call(ctx, MethodSpaceLifecycle, payload); err != nil {
			errs = append(errs, fmt.Errorf("wire: space.lifecycle to %q: %w", t.slug, err))
		}
	}
	return errors.Join(errs...)
}

// DispatchSpaceLifecycleToPlugin sends a `space.lifecycle` notification to one specific connected plugin.
func (h *Hub) DispatchSpaceLifecycleToPlugin(ctx context.Context, slug string, evt extsdk.SpaceLifecycleEvent) error {
	if h == nil {
		return nil
	}
	if err := evt.Validate(); err != nil {
		return fmt.Errorf("wire: invalid space.lifecycle event: %w", err)
	}
	if evt.OccurredAt.IsZero() {
		evt.OccurredAt = time.Now().UTC()
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	payload, err := json.Marshal(SpaceLifecycleParams{Event: evt})
	if err != nil {
		return fmt.Errorf("wire: marshal space.lifecycle: %w", err)
	}
	_, _, err = peer.Call(ctx, MethodSpaceLifecycle, payload)
	return err
}
