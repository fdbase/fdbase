package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	modagentrooms "github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	coreconv "github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type convAccessContext struct {
	Conv        coreconv.Conversation
	Participant *coreconv.Participant
	Principal   auth.Principal
	HasAuth     bool
}

// requireConversationAccess enforces Defense-in-Depth Fail-Closed ACL for all conversation endpoints:
//   - Layer 1: Org isolation (conv.OrgID == caller.OrgID, else 404 anti-enumeration) + Space ACL + Project ACL.
//   - Layer 2: For visibility='private' (private channels & DMs), caller MUST hold a non-left user participant
//     record (or match conv.OwnerID for legacy DMs without a participant row), else 404 NOT_FOUND anti-enumeration.
func (h *Handler) requireConversationAccess(ctx context.Context, convID, requiredPerm string) (convAccessContext, error) {
	return h.requireConversationAccessWithPrivateErr(
		ctx,
		convID,
		requiredPerm,
		httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "conversation not found"),
	)
}

func (h *Handler) requireConversationAccessWithPrivateErr(ctx context.Context, convID, requiredPerm string, privateDenyErr error) (convAccessContext, error) {
	if h.Conversations == nil {
		return convAccessContext{}, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
	}
	conv, err := h.Conversations.GetConversation(ctx, convID)
	if err != nil {
		return convAccessContext{}, httpx.MapErr(err)
	}
	if h.Auth == nil {
		if err := h.checkProjectAccess(ctx, conv.ProjectID, conv.SpaceID); err != nil {
			return convAccessContext{}, err
		}
		var p auth.Principal
		if ctxP, ok := auth.PrincipalFromContext(ctx); ok {
			p = ctxP
		} else {
			p = auth.Principal{
				Org:  auth.Organization{ID: httpx.DefaultOrgID},
				User: auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: httpx.DefaultOrgID},
			}
		}
		return convAccessContext{
			Conv:      conv,
			Principal: p,
			HasAuth:   false,
		}, nil
	}

	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return convAccessContext{}, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if conv.OrgID != "" && conv.OrgID != p.Org.ID {
		return convAccessContext{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "conversation not found")
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, conv.SpaceID, requiredPerm); err != nil {
		return convAccessContext{}, err
	}
	if err := h.checkProjectAccess(ctx, conv.ProjectID, conv.SpaceID); err != nil {
		return convAccessContext{}, err
	}

	var partPtr *coreconv.Participant
	part, found, pErr := h.Conversations.GetUserParticipant(ctx, conv.ID, p.User.ID)
	if pErr != nil {
		return convAccessContext{}, httpx.MapErr(pErr)
	}
	if found {
		partCopy := part
		partPtr = &partCopy
	}

	if conv.Visibility == coreconv.VisibilityPrivate {
		isActiveMember := partPtr != nil && partPtr.Status != coreconv.ParticipantStatusLeft
		isLegacyDMOwner := partPtr == nil && conv.Kind == coreconv.KindDM && conv.OwnerID != "" && conv.OwnerID == p.User.ID
		if !isActiveMember && !isLegacyDMOwner {
			return convAccessContext{}, privateDenyErr
		}
	}

	return convAccessContext{
		Conv:        conv,
		Participant: partPtr,
		Principal:   p,
		HasAuth:     true,
	}, nil
}

func (h *Handler) isChannelModeratorOrAdmin(ctx context.Context, access convAccessContext) bool {
	if !access.HasAuth {
		return true
	}
	if httpx.IsAdminRole(access.Principal.User.Role) {
		return true
	}
	if access.Participant != nil && access.Participant.Status != coreconv.ParticipantStatusLeft {
		if access.Participant.Role == coreconv.ParticipantRoleOwner || access.Participant.Role == coreconv.ParticipantRoleModerator {
			return true
		}
	}
	if access.Conv.OwnerID != "" && access.Conv.OwnerID == access.Principal.User.ID {
		if access.Participant == nil || access.Participant.Status != coreconv.ParticipantStatusLeft {
			return true
		}
	}
	if h.Auth != nil {
		if perm, err := h.Auth.EffectiveSpacePerm(ctx, access.Principal.User.ID, access.Conv.SpaceID); err == nil && perm == auth.PermAdmin {
			return true
		}
	}
	return false
}

func (h *Handler) resolveAndValidateAgentParticipant(
	ctx context.Context,
	orgID, spaceID, spacePolicy, agentID, role, displayName, avatarRef string,
	meta json.RawMessage,
) (coreconv.UpsertParticipantInput, error) {
	agentID = strings.TrimSpace(agentID)
	if _, err := uuid.Parse(agentID); err != nil {
		return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "agent subject_id must be a valid UUID")
	}
	if role == "" {
		role = coreconv.ParticipantRoleMember
	}

	out := coreconv.UpsertParticipantInput{
		SubjectType: coreconv.SubjectAgent,
		SubjectID:   agentID,
		Role:        role,
		Status:      coreconv.ParticipantStatusActive,
		DisplayName: strings.TrimSpace(displayName),
		AvatarRef:   strings.TrimSpace(avatarRef),
		Meta:        meta,
	}

	if agentID == coreconv.DefaultInternalAgentID {
		if out.DisplayName == "" {
			out.DisplayName = coreconv.DefaultInternalAgentName
		}
		return out, nil
	}

	if h.AgentRooms != nil {
		prof, err := h.AgentRooms.GetProfile(ctx, orgID, agentID)
		if err != nil {
			if errors.Is(err, modagentrooms.ErrNotFound) {
				return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "agent profile not found")
			}
			return coreconv.UpsertParticipantInput{}, httpx.MapErr(err)
		}
		if prof.SpaceID != "" && spaceID != "" && prof.SpaceID != spaceID {
			return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "agent profile belongs to a different space")
		}
		if err := modagentrooms.ValidateProfileForSpace(prof, spacePolicy); err != nil {
			if errors.Is(err, modagentrooms.ErrExternalAgentBlocked) {
				return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusForbidden, "LOCAL_ONLY_VIOLATION", err.Error())
			}
			return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", err.Error())
		}
		if out.DisplayName == "" {
			out.DisplayName = prof.Name
		}
		if out.AvatarRef == "" {
			out.AvatarRef = prof.AvatarRef
		}
		if len(out.Meta) == 0 || string(out.Meta) == "{}" {
			out.Meta = coreconv.FormatJSON(map[string]any{
				"profile_slug": prof.Slug,
				"kind":         prof.Kind,
				"engine":       prof.Engine,
				"billing_mode": prof.BillingMode,
			})
		}
	} else if strings.EqualFold(strings.TrimSpace(spacePolicy), coreconv.SpaceModelPolicyLocalOnly) {
		// Fail-closed if meta declares external kind or cloud billing_mode when AgentRooms is unmounted.
		if len(meta) > 0 {
			var m struct {
				Kind        string `json:"kind"`
				BillingMode string `json:"billing_mode"`
			}
			if json.Unmarshal(meta, &m) == nil {
				if (m.Kind != "" && m.Kind != modagentrooms.AgentKindInternal) || strings.EqualFold(m.BillingMode, coreconv.BillingModeBYOS) {
					return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusForbidden, "LOCAL_ONLY_VIOLATION", "external or BYOS agent is blocked in local_only space")
				}
			}
		}
	}
	return out, nil
}

func (h *Handler) resolveAndValidateUserParticipant(
	ctx context.Context,
	orgID, userID, role, displayName, avatarRef string,
) (coreconv.UpsertParticipantInput, error) {
	userID = strings.TrimSpace(userID)
	if _, err := uuid.Parse(userID); err != nil {
		return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "user subject_id must be a valid UUID")
	}
	if role == "" {
		role = coreconv.ParticipantRoleMember
	}
	out := coreconv.UpsertParticipantInput{
		SubjectType: coreconv.SubjectUser,
		SubjectID:   userID,
		Role:        role,
		Status:      coreconv.ParticipantStatusActive,
		DisplayName: strings.TrimSpace(displayName),
		AvatarRef:   strings.TrimSpace(avatarRef),
	}
	if h.Auth != nil {
		u, err := h.Auth.GetUser(ctx, userID)
		if err != nil {
			if errors.Is(err, auth.ErrNotFound) {
				return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "user not found")
			}
			return coreconv.UpsertParticipantInput{}, httpx.MapErr(err)
		}
		if orgID != "" && u.OrgID != orgID {
			return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "user not found")
		}
		if u.Status != auth.StatusActive {
			return coreconv.UpsertParticipantInput{}, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "cannot add inactive user to conversation")
		}
		if out.DisplayName == "" {
			if strings.TrimSpace(u.DisplayName) != "" {
				out.DisplayName = u.DisplayName
			} else {
				out.DisplayName = u.Username
			}
		}
	}
	return out, nil
}

// --- Channel Groups DTOs ---

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type ListChannelGroupsOutput struct {
	Body struct {
		Items []coreconv.ConversationGroup `json:"items"`
	}
}

type CreateChannelGroupInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug             string `json:"slug,omitempty"`
		Name             string `json:"name"`
		SortOrder        int    `json:"sort_order,omitempty"`
		CollapsedDefault bool   `json:"collapsed_default,omitempty"`
	}
}

type ChannelGroupOutput struct {
	Body coreconv.ConversationGroup
}

type UpdateChannelGroupInput struct {
	Slug    string `path:"slug"`
	GroupID string `path:"group_id"`
	Body    struct {
		Slug             *string `json:"slug,omitempty"`
		Name             *string `json:"name,omitempty"`
		SortOrder        *int    `json:"sort_order,omitempty"`
		CollapsedDefault *bool   `json:"collapsed_default,omitempty"`
	}
}

type DeleteChannelGroupInput struct {
	Slug    string `path:"slug"`
	GroupID string `path:"group_id"`
}

// --- Participants & Membership DTOs ---

type ListParticipantsInput struct {
	ID          string `path:"id"`
	IncludeLeft bool   `query:"include_left" default:"false"`
}

type ListParticipantsOutput struct {
	Body struct {
		Items []coreconv.Participant `json:"items"`
	}
}

type AddParticipantInput struct {
	ID   string `path:"id"`
	Body struct {
		SubjectType       string          `json:"subject_type" enum:"user,agent,contact"`
		SubjectID         string          `json:"subject_id"`
		Role              string          `json:"role,omitempty" enum:",owner,moderator,member,observer"`
		ExternalHandle    string          `json:"external_handle,omitempty"`
		DisplayName       string          `json:"display_name,omitempty"`
		AvatarRef         string          `json:"avatar_ref,omitempty"`
		NotificationLevel string          `json:"notification_level,omitempty" enum:",all,mentions,muted"`
		Meta              json.RawMessage `json:"meta,omitempty"`
	}
}

type ParticipantOutput struct {
	Body coreconv.Participant
}

type UpdateParticipantHTTPInput struct {
	ID            string `path:"id"`
	ParticipantID string `path:"participant_id"`
	Body          struct {
		Role              *string `json:"role,omitempty" enum:",owner,moderator,member,observer"`
		Status            *string `json:"status,omitempty" enum:",active,muted,left"`
		NotificationLevel *string `json:"notification_level,omitempty" enum:",all,mentions,muted"`
	}
}

type RemoveParticipantInput struct {
	ID            string `path:"id"`
	ParticipantID string `path:"participant_id"`
}

type LeaveConversationOutput struct {
	Body struct {
		Left           bool   `json:"left"`
		ConversationID string `json:"conversation_id"`
	}
}

// --- Read Cursor & Unread Summary DTOs ---

type MarkConversationReadInput struct {
	ID   string `path:"id"`
	Body struct {
		LastReadSeq *int64 `json:"last_read_seq,omitempty"`
		Seq         *int64 `json:"seq,omitempty"`
	}
}

type MarkConversationReadOutput struct {
	Body coreconv.MarkReadResult
}

type GetUnreadSummaryInput struct {
	SpaceID   string `query:"space_id"`
	SpaceSlug string `query:"space_slug"`
}

type GetUnreadSummaryOutput struct {
	Body coreconv.UnreadSummary
}

func (h *Handler) registerChannelRoutes(api huma.API) {
	// --- Unread Summary & Read Cursor ---

	huma.Register(api, huma.Operation{
		OperationID: "get-conversations-unread-summary",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/unread-summary",
		Summary:     "Get unread message and mention counts across accessible conversations",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *GetUnreadSummaryInput) (*GetUnreadSummaryOutput, error) {
		if h.Conversations == nil {
			return &GetUnreadSummaryOutput{Body: coreconv.UnreadSummary{Items: []coreconv.ConversationUnreadItem{}}}, nil
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		spaceSlug := strings.TrimSpace(in.SpaceSlug)
		orgID := httpx.CurrentOrgID(ctx)
		var viewerUserID string
		var allowedSpaceIDs []string
		enforcePrivateACL := false

		if h.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
			orgID = p.Org.ID
			viewerUserID = p.User.ID
			enforcePrivateACL = true

			if spaceID != "" {
				if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermRead); err != nil {
					return nil, err
				}
			} else if spaceSlug != "" && h.Store != nil {
				sp, sErr := h.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
				if sErr != nil {
					if errors.Is(sErr, storage.ErrNotFound) {
						return &GetUnreadSummaryOutput{Body: coreconv.UnreadSummary{Items: []coreconv.ConversationUnreadItem{}}}, nil
					}
					return nil, httpx.MapErr(sErr)
				}
				if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
					return nil, err
				}
				spaceID = sp.ID
			} else {
				spaces, sErr := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
				if sErr != nil {
					return nil, sErr
				}
				if len(spaces) == 0 {
					return &GetUnreadSummaryOutput{Body: coreconv.UnreadSummary{Items: []coreconv.ConversationUnreadItem{}}}, nil
				}
				allowedSpaceIDs = make([]string, 0, len(spaces))
				for _, sp := range spaces {
					allowedSpaceIDs = append(allowedSpaceIDs, sp.ID)
				}
			}
		} else {
			viewerUserID = httpx.CurrentUserID(ctx)
		}

		summary, err := h.Conversations.GetUnreadSummary(ctx, coreconv.UnreadSummaryFilter{
			OrgID:             orgID,
			SpaceID:           spaceID,
			SpaceSlug:         spaceSlug,
			AllowedSpaceIDs:   allowedSpaceIDs,
			ViewerUserID:      viewerUserID,
			EnforcePrivateACL: enforcePrivateACL,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		// Enforce private project ACL on project-bound conversations in unread summary.
		if h.Auth != nil && h.CheckProjectAccess != nil && len(summary.Items) > 0 {
			checked := make(map[string]bool)
			filtered := make([]coreconv.ConversationUnreadItem, 0, len(summary.Items))
			var totalUnread, totalMentions int64
			for _, item := range summary.Items {
				if item.ProjectID != "" {
					allowed, seen := checked[item.ProjectID]
					if !seen {
						allowed = h.checkProjectAccess(ctx, item.ProjectID, item.SpaceID) == nil
						checked[item.ProjectID] = allowed
					}
					if !allowed {
						continue
					}
				}
				filtered = append(filtered, item)
				totalUnread += item.UnreadCount
				totalMentions += item.UnreadMentionsCount
			}
			summary.Items = filtered
			summary.TotalUnread = totalUnread
			summary.TotalUnreadMentions = totalMentions
		}
		if summary.Items == nil {
			summary.Items = []coreconv.ConversationUnreadItem{}
		}
		return &GetUnreadSummaryOutput{Body: summary}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "mark-conversation-read",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/read",
		Summary:     "Idempotently advance the caller's read cursor via monotonic GREATEST(last_read_seq, seq)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *MarkConversationReadInput) (*MarkConversationReadOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		userID := strings.TrimSpace(access.Principal.User.ID)
		if userID == "" {
			userID = strings.TrimSpace(access.Conv.OwnerID)
		}
		if userID == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "authenticated user required to update read cursor")
		}
		targetSeq := access.Conv.LastSeq
		if in.Body.LastReadSeq != nil {
			targetSeq = *in.Body.LastReadSeq
		} else if in.Body.Seq != nil {
			targetSeq = *in.Body.Seq
		}
		if targetSeq < 0 {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "last_read_seq must be >= 0")
		}
		res, err := h.Conversations.MarkConversationRead(ctx, access.Conv.ID, userID, targetSeq)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MarkConversationReadOutput{Body: res}, nil
	})

	// --- Space Channel Groups CRUD ---

	huma.Register(api, huma.Operation{
		OperationID: "list-space-channel-groups",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/channel-groups",
		Summary:     "List sidebar channel groups for a space ordered by sort_order ASC",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListChannelGroupsOutput, error) {
		if h.Conversations == nil || h.Store == nil {
			out := &ListChannelGroupsOutput{}
			out.Body.Items = []coreconv.ConversationGroup{}
			return out, nil
		}
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		items, err := h.Conversations.ListConversationGroups(ctx, sp.OrgID, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreconv.ConversationGroup{}
		}
		out := &ListChannelGroupsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-channel-group",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/channel-groups",
		Summary:       "Create a sidebar channel group in a space",
		Tags:          []string{"Conversations"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateChannelGroupInput) (*ChannelGroupOutput, error) {
		if h.Conversations == nil || h.Store == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
		}
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		orgID := sp.OrgID
		if orgID == "" {
			orgID = httpx.CurrentOrgID(ctx)
		}
		grp, err := h.Conversations.CreateConversationGroup(ctx, coreconv.CreateConversationGroupInput{
			OrgID:            orgID,
			SpaceID:          sp.ID,
			Slug:             strings.TrimSpace(in.Body.Slug),
			Name:             strings.TrimSpace(in.Body.Name),
			SortOrder:        in.Body.SortOrder,
			CollapsedDefault: in.Body.CollapsedDefault,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ChannelGroupOutput{Body: grp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-space-channel-group",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/channel-groups/{group_id}",
		Summary:     "Update a sidebar channel group's name, slug, sort_order, or collapsed_default",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *UpdateChannelGroupInput) (*ChannelGroupOutput, error) {
		if h.Conversations == nil || h.Store == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
		}
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		existing, err := h.Conversations.GetConversationGroup(ctx, in.GroupID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID || (sp.OrgID != "" && existing.OrgID != sp.OrgID) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "channel group not found")
		}
		if in.Body.Slug == nil && in.Body.Name == nil && in.Body.SortOrder == nil && in.Body.CollapsedDefault == nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "at least one mutable field is required")
		}
		updated, err := h.Conversations.UpdateConversationGroup(ctx, existing.ID, coreconv.UpdateConversationGroupInput{
			Slug:             in.Body.Slug,
			Name:             in.Body.Name,
			SortOrder:        in.Body.SortOrder,
			CollapsedDefault: in.Body.CollapsedDefault,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ChannelGroupOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-channel-group",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/channel-groups/{group_id}",
		Summary:     "Delete a sidebar channel group (member channels remain ungrouped)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *DeleteChannelGroupInput) (*httpx.DeletedOutput, error) {
		if h.Conversations == nil || h.Store == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
		}
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		existing, err := h.Conversations.GetConversationGroup(ctx, in.GroupID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID || (sp.OrgID != "" && existing.OrgID != sp.OrgID) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "channel group not found")
		}
		if err := h.Conversations.DeleteConversationGroup(ctx, existing.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = existing.ID
		return out, nil
	})

	// --- Participants & Membership ---

	huma.Register(api, huma.Operation{
		OperationID: "list-conversation-participants",
		Method:      http.MethodGet,
		Path:        "/api/v1/conversations/{id}/participants",
		Summary:     "List human and AI employee participants in a conversation",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *ListParticipantsInput) (*ListParticipantsOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		all, err := h.Conversations.ListParticipants(ctx, access.Conv.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		items := make([]coreconv.Participant, 0, len(all))
		for _, p := range all {
			if !in.IncludeLeft && p.Status == coreconv.ParticipantStatusLeft {
				continue
			}
			items = append(items, p)
		}
		out := &ListParticipantsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "add-conversation-participant",
		Method:        http.MethodPost,
		Path:          "/api/v1/conversations/{id}/participants",
		Summary:       "Invite a user or bind a resident AI employee to a conversation",
		Tags:          []string{"Conversations"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *AddParticipantInput) (*ParticipantOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		conv := access.Conv
		if conv.Status == coreconv.StatusArchived || conv.ArchivedAt != nil {
			return nil, httpx.NewCodedError(http.StatusConflict, "CHANNEL_ARCHIVED", "archived conversation is read-only")
		}

		role := strings.TrimSpace(in.Body.Role)
		if role == "" {
			role = coreconv.ParticipantRoleMember
		}
		needsMod := conv.Visibility == coreconv.VisibilityPrivate ||
			conv.PostingPolicy == coreconv.PostingPolicyModeratorsOnly ||
			role == coreconv.ParticipantRoleOwner ||
			role == coreconv.ParticipantRoleModerator
		if needsMod && !h.isChannelModeratorOrAdmin(ctx, access) {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only owners, moderators, or admins may invite members to this conversation or assign elevated roles")
		}

		subjectType := strings.TrimSpace(in.Body.SubjectType)
		var upsertIn coreconv.UpsertParticipantInput
		switch subjectType {
		case coreconv.SubjectAgent:
			spacePolicy := h.resolveSpaceModelPolicy(ctx, conv.SpaceID)
			var vErr error
			upsertIn, vErr = h.resolveAndValidateAgentParticipant(
				ctx, conv.OrgID, conv.SpaceID, spacePolicy,
				in.Body.SubjectID, role, in.Body.DisplayName, in.Body.AvatarRef, in.Body.Meta,
			)
			if vErr != nil {
				return nil, vErr
			}
		case coreconv.SubjectUser:
			var vErr error
			upsertIn, vErr = h.resolveAndValidateUserParticipant(
				ctx, conv.OrgID, in.Body.SubjectID, role, in.Body.DisplayName, in.Body.AvatarRef,
			)
			if vErr != nil {
				return nil, vErr
			}
		case coreconv.SubjectContact:
			upsertIn = coreconv.UpsertParticipantInput{
				SubjectType:    coreconv.SubjectContact,
				SubjectID:      strings.TrimSpace(in.Body.SubjectID),
				Role:           role,
				Status:         coreconv.ParticipantStatusActive,
				ExternalHandle: strings.TrimSpace(in.Body.ExternalHandle),
				DisplayName:    strings.TrimSpace(in.Body.DisplayName),
				AvatarRef:      strings.TrimSpace(in.Body.AvatarRef),
				Meta:           in.Body.Meta,
			}
		default:
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "subject_type must be user, agent, or contact")
		}

		upsertIn.ConversationID = conv.ID
		upsertIn.ExternalHandle = strings.TrimSpace(in.Body.ExternalHandle)
		if nl := strings.TrimSpace(in.Body.NotificationLevel); nl != "" {
			upsertIn.NotificationLevel = nl
		}

		part, err := h.Conversations.UpsertParticipant(ctx, upsertIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ParticipantOutput{Body: part}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-conversation-participant",
		Method:      http.MethodPatch,
		Path:        "/api/v1/conversations/{id}/participants/{participant_id}",
		Summary:     "Update a participant's role, status, or notification_level",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *UpdateParticipantHTTPInput) (*ParticipantOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		if in.Body.Role == nil && in.Body.Status == nil && in.Body.NotificationLevel == nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "at least one of role, status, or notification_level is required")
		}
		target, err := h.Conversations.GetParticipantByID(ctx, in.ParticipantID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if target.ConversationID != access.Conv.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "participant not found")
		}

		isSelf := access.HasAuth && target.SubjectType == coreconv.SubjectUser && target.SubjectID == access.Principal.User.ID
		mutatingGovernance := in.Body.Role != nil || in.Body.Status != nil
		if !isSelf || mutatingGovernance {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, access.Conv.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
			if !h.isChannelModeratorOrAdmin(ctx, access) {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only owners, moderators, or admins may modify participant roles or other members")
			}
		}

		updated, err := h.Conversations.UpdateParticipant(ctx, target.ID, coreconv.UpdateParticipantInput{
			Role:              in.Body.Role,
			Status:            in.Body.Status,
			NotificationLevel: in.Body.NotificationLevel,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ParticipantOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "remove-conversation-participant",
		Method:      http.MethodDelete,
		Path:        "/api/v1/conversations/{id}/participants/{participant_id}",
		Summary:     "Remove a participant or unbind a resident AI employee from a conversation",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *RemoveParticipantInput) (*httpx.DeletedOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		target, err := h.Conversations.GetParticipantByID(ctx, in.ParticipantID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if target.ConversationID != access.Conv.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "participant not found")
		}
		isSelf := access.HasAuth && target.SubjectType == coreconv.SubjectUser && target.SubjectID == access.Principal.User.ID
		if !isSelf && !h.isChannelModeratorOrAdmin(ctx, access) {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only owners, moderators, or admins may remove other participants")
		}
		if err := h.Conversations.RemoveParticipant(ctx, target.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = target.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "join-conversation",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/join",
		Summary:     "Self-join a space-visible channel (hard-rejected 403 for non-members on private channels)",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ParticipantOutput, error) {
		if h.Conversations == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "conversations service requires PostgreSQL backend")
		}
		conv, err := h.Conversations.GetConversation(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		var userID, displayName string
		if h.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
			if conv.OrgID != "" && conv.OrgID != p.Org.ID {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "conversation not found")
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, conv.SpaceID, auth.PermRead); err != nil {
				return nil, err
			}
			if err := h.checkProjectAccess(ctx, conv.ProjectID, conv.SpaceID); err != nil {
				return nil, err
			}
			userID = p.User.ID
			displayName = p.User.DisplayName
			if strings.TrimSpace(displayName) == "" {
				displayName = p.User.Username
			}

			if conv.Visibility == coreconv.VisibilityPrivate {
				existing, found, gErr := h.Conversations.GetUserParticipant(ctx, conv.ID, userID)
				if gErr != nil {
					return nil, httpx.MapErr(gErr)
				}
				if found && existing.Status != coreconv.ParticipantStatusLeft {
					return &ParticipantOutput{Body: existing}, nil
				}
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "cannot self-join a private conversation; invitation required")
			}
		} else {
			userID = httpx.CurrentUserID(ctx)
			if userID == "" {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "authenticated user required to join conversation")
			}
		}

		if conv.Status == coreconv.StatusArchived || conv.ArchivedAt != nil {
			return nil, httpx.NewCodedError(http.StatusConflict, "CHANNEL_ARCHIVED", "cannot join an archived conversation")
		}

		part, err := h.Conversations.UpsertParticipant(ctx, coreconv.UpsertParticipantInput{
			ConversationID:       conv.ID,
			SubjectType:          coreconv.SubjectUser,
			SubjectID:            userID,
			Role:                 coreconv.ParticipantRoleMember,
			Status:               coreconv.ParticipantStatusActive,
			DisplayName:          displayName,
			PreserveElevatedRole: true,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ParticipantOutput{Body: part}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "leave-conversation",
		Method:      http.MethodPost,
		Path:        "/api/v1/conversations/{id}/leave",
		Summary:     "Leave a conversation or channel",
		Tags:        []string{"Conversations"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*LeaveConversationOutput, error) {
		access, err := h.requireConversationAccess(ctx, in.ID, auth.PermRead)
		if err != nil {
			return nil, err
		}
		userID := strings.TrimSpace(access.Principal.User.ID)
		if userID == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "authenticated user required to leave conversation")
		}
		if err := h.Conversations.LeaveConversation(ctx, access.Conv.ID, userID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &LeaveConversationOutput{}
		out.Body.Left = true
		out.Body.ConversationID = access.Conv.ID
		return out, nil
	})
}
