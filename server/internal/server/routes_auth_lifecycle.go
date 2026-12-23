package server

import (
	"context"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
)

// --- Password Lifecycle, Profile, Sessions, Desktop OIDC Exchange & Pair Code Schemas ---

type UpdateMeInput struct {
	Body struct {
		DisplayName *string `json:"display_name,omitempty"`
		Locale      *string `json:"locale,omitempty"`
		Timezone    *string `json:"timezone,omitempty"`
	}
}

type UpdateMeOutput struct {
	Body struct {
		User auth.User `json:"user"`
	}
}

type ChangePasswordBodyInput struct {
	Body struct {
		CurrentPassword      string `json:"current_password" minLength:"1"`
		NewPassword          string `json:"new_password" minLength:"8"`
		RevokeOtherSessions  *bool  `json:"revoke_other_sessions,omitempty"`
		RevokeTokensAndNodes *bool  `json:"revoke_tokens_and_nodes,omitempty"`
	}
}

type ChangePasswordOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		OK              bool `json:"ok"`
		RevokedSessions int  `json:"revoked_sessions"`
	}
}

type AdminResetPasswordBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		NewPassword   string `json:"new_password,omitempty"`
		RequireChange *bool  `json:"require_change,omitempty"`
	}
}

type AdminResetPasswordOutput struct {
	Body struct {
		OK                 bool      `json:"ok"`
		User               auth.User `json:"user"`
		TemporaryPassword  string    `json:"temporary_password,omitempty"`
		MustChangePassword bool      `json:"must_change_password"`
	}
}

type EnableUserOutput struct {
	Body struct {
		OK   bool      `json:"ok"`
		User auth.User `json:"user"`
	}
}

type UpdateUserRoleBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Role string `json:"role" enum:"owner,admin,fde,member"`
	}
}

type UpdateUserRoleOutput struct {
	Body struct {
		OK   bool      `json:"ok"`
		User auth.User `json:"user"`
	}
}

type ListOrgSessionsInput struct {
	UserID string `query:"user_id"`
	Limit  int    `query:"limit" default:"100" minimum:"1" maximum:"200"`
}

type ListOrgSessionsOutput struct {
	Body struct {
		Items []auth.OrgSessionInfo `json:"items"`
	}
}

type RevokeAllUserSessionsBodyInput struct {
	ID   string `path:"id"`
	Body *struct {
		RevokeTokensAndNodes bool `json:"revoke_tokens_and_nodes,omitempty"`
	}
}

type RevokeAllUserSessionsOutput struct {
	Body struct {
		OK              bool `json:"ok"`
		RevokedSessions int  `json:"revoked_sessions"`
	}
}

type ListAuthSessionsOutput struct {
	Body struct {
		Items []auth.SessionInfo `json:"items"`
	}
}

type RevokeOtherSessionsOutput struct {
	Body struct {
		OK              bool `json:"ok"`
		RevokedSessions int  `json:"revoked_sessions"`
	}
}

type DesktopExchangeInput struct {
	Body struct {
		Code         string `json:"code" minLength:"1"`
		CodeVerifier string `json:"code_verifier" minLength:"1"`
		DeviceName   string `json:"device_name,omitempty"`
	}
}

type DesktopExchangeOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		User                  auth.User         `json:"user"`
		Org                   auth.Organization `json:"org"`
		SessionID             string            `json:"session_id"`
		ExpiresAt             time.Time         `json:"expires_at"`
		DesktopToken          string            `json:"desktop_token,omitempty"`
		DesktopTokenID        string            `json:"desktop_token_id,omitempty"`
		DesktopTokenExpiresAt *time.Time        `json:"desktop_token_expires_at,omitempty"`
		DesktopTokenScopes    []string          `json:"desktop_token_scopes,omitempty"`
	}
}

type WebSessionTicketOutput struct {
	Body auth.WebSessionTicketResult
}

type WebSessionTicketExchangeInput struct {
	Body struct {
		Ticket string `json:"ticket" minLength:"1"`
	}
}

type WebSessionTicketExchangeOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		User      auth.User         `json:"user"`
		Org       auth.Organization `json:"org"`
		SessionID string            `json:"session_id"`
		ExpiresAt time.Time         `json:"expires_at"`
	}
}

type CreatePairCodeOutput struct {
	Body struct {
		Code      string    `json:"code"`
		ExpiresAt time.Time `json:"expires_at"`
		PairURI   string    `json:"pair_uri"`
	}
}

type PairCodePreviewInput struct {
	Body struct {
		Code string `json:"code" minLength:"1"`
	}
}

type PairCodePreviewOutput struct {
	Body auth.PairCodePreview
}

type PairCodeRedeemInput struct {
	Body struct {
		Code         string         `json:"code" minLength:"1"`
		DeviceName   string         `json:"device_name,omitempty"`
		DeviceID     string         `json:"device_id,omitempty"`
		EnrollNode   bool           `json:"enroll_node,omitempty"`
		Capabilities map[string]any `json:"capabilities,omitempty"`
	}
}

type PairCodeRedeemOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		User                  auth.User              `json:"user"`
		Org                   auth.Organization      `json:"org"`
		SessionID             string                 `json:"session_id"`
		ExpiresAt             time.Time              `json:"expires_at"`
		DesktopToken          string                 `json:"desktop_token,omitempty"`
		DesktopTokenID        string                 `json:"desktop_token_id,omitempty"`
		DesktopTokenExpiresAt *time.Time             `json:"desktop_token_expires_at,omitempty"`
		DesktopTokenScopes    []string               `json:"desktop_token_scopes,omitempty"`
		Node                  *devstudio.ComputeNode `json:"node,omitempty"`
		NodeToken             string                 `json:"node_token,omitempty"`
	}
}

var nonSlugCharsRe = regexp.MustCompile(`[^a-z0-9-]+`)

func registerAuthLifecycleRoutes(api huma.API, deps Dependencies) {
	// Dedicated IP rate limiter for public pair-code preview/redeem endpoints.
	pairLimiter := auth.NewLoginRateLimiter(auth.RateLimitConfig{
		IPMaxAttempts: 20,
		IPWindow:      5 * time.Minute,
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-auth-me",
		Method:      http.MethodPatch,
		Path:        "/api/v1/auth/me",
		Summary:     "Update current user's profile and roaming preferences (display_name, locale, timezone)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *UpdateMeInput) (*UpdateMeOutput, error) {
		if deps.Auth == nil {
			out := &UpdateMeOutput{}
			out.Body.User = auth.User{
				ID:          "00000000-0000-0000-0000-000000000001",
				OrgID:       defaultOrgID,
				Username:    "local-dev",
				DisplayName: "Local Developer",
				Role:        auth.RoleOwner,
				Locale:      "en",
				Timezone:    "UTC",
				Status:      auth.StatusActive,
			}
			if in.Body.DisplayName != nil {
				out.Body.User.DisplayName = strings.TrimSpace(*in.Body.DisplayName)
			}
			if in.Body.Locale != nil {
				out.Body.User.Locale = strings.TrimSpace(*in.Body.Locale)
			}
			if in.Body.Timezone != nil {
				out.Body.User.Timezone = strings.TrimSpace(*in.Body.Timezone)
			}
			return out, nil
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		u, err := deps.Auth.UpdateUserProfile(ctx, p.User.ID, auth.UpdateProfileInput{
			DisplayName: in.Body.DisplayName,
			Locale:      in.Body.Locale,
			Timezone:    in.Body.Timezone,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		out := &UpdateMeOutput{}
		out.Body.User = u
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "change-own-password",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/password",
		Summary:     "Change current user's password (cookie-only), rotate current session, and optionally revoke sibling sessions/tokens/nodes",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *ChangePasswordBodyInput) (*ChangePasswordOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service requires PostgreSQL backend")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		meta := metaFromContext(ctx)
		res, err := deps.Auth.ChangePassword(ctx, p.User.ID, p.SessionID, meta.clientIP, meta.userAgent, auth.ChangePasswordInput{
			CurrentPassword:      in.Body.CurrentPassword,
			NewPassword:          in.Body.NewPassword,
			RevokeOtherSessions:  in.Body.RevokeOtherSessions,
			RevokeTokensAndNodes: in.Body.RevokeTokensAndNodes,
		})
		if err != nil {
			return nil, mapErr(err)
		}

		if res.RevokedSessions > 0 && deps.AuthEvents != nil {
			deps.AuthEvents.BroadcastSessionRevoked(p.User.ID, "", res.SessionID, "password_changed")
		}
		if res.RevokeNodesNeeded {
			if deps.RunTokens != nil {
				deps.RunTokens.RevokeUser(p.User.ID)
			}
			if deps.DevStudio != nil {
				_, _ = deps.DevStudio.RevokeNodesByOwner(ctx, p.Org.ID, p.User.ID)
			}
			if deps.ComputeNodeHub != nil {
				deps.ComputeNodeHub.DisconnectUser(p.User.ID, int(bridge.StatusCodeAuthRevoked), "password_changed")
			}
		}

		out := &ChangePasswordOutput{
			SetCookie: buildSessionCookieHeader(res.SessionToken, res.SessionExpiresAt, meta.isSecure),
		}
		out.Body.OK = true
		out.Body.RevokedSessions = res.RevokedSessions
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "admin-reset-user-password",
		Method:      http.MethodPost,
		Path:        "/api/v1/users/{id}/password",
		Summary:     "Reset a member's password (owner/admin cookie-only; admin cannot reset owner; triggers full session & node revocation cascade)",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *AdminResetPasswordBodyInput) (*AdminResetPasswordOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.Auth.AdminResetPassword(ctx, p.User, in.ID, auth.AdminResetPasswordInput{
			NewPassword:   in.Body.NewPassword,
			RequireChange: in.Body.RequireChange,
		})
		if err != nil {
			return nil, mapErr(err)
		}

		executeUserRevocationCascade(ctx, deps, p.Org.ID, in.ID, "password_reset_by_admin", int(bridge.StatusCodeAuthRevoked))
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.password_reset",
			TargetType: "user",
			TargetID:   in.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"username":             res.User.Username,
				"must_change_password": res.MustChangePassword,
			},
		})

		out := &AdminResetPasswordOutput{}
		out.Body.OK = true
		out.Body.User = res.User
		out.Body.TemporaryPassword = res.TemporaryPassword
		out.Body.MustChangePassword = res.MustChangePassword
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "enable-user",
		Method:      http.MethodPost,
		Path:        "/api/v1/users/{id}/enable",
		Summary:     "Re-enable a disabled organization user account (owner/admin cookie-only)",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *IDPathInput) (*EnableUserOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		u, err := deps.Auth.EnableUser(ctx, p.User, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.enabled",
			TargetType: "user",
			TargetID:   u.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"username": u.Username,
			},
		})
		out := &EnableUserOutput{}
		out.Body.OK = true
		out.Body.User = u
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-user-role",
		Method:      http.MethodPatch,
		Path:        "/api/v1/users/{id}/role",
		Summary:     "Change an organization member's RBAC role (owner/admin cookie-only; admin cannot modify or grant owner)",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *UpdateUserRoleBodyInput) (*UpdateUserRoleOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := deps.Auth.UpdateUserRole(ctx, p.User, in.ID, in.Body.Role)
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.role_updated",
			TargetType: "user",
			TargetID:   updated.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"username": updated.Username,
				"new_role": updated.Role,
			},
		})
		out := &UpdateUserRoleOutput{}
		out.Body.OK = true
		out.Body.User = updated
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-user-sessions",
		Method:      http.MethodGet,
		Path:        "/api/v1/users/{id}/sessions",
		Summary:     "List active interactive sessions for a member within the current organization (owner/admin cookie-only)",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *IDPathInput) (*ListOrgSessionsOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := deps.Auth.ListOrgSessions(ctx, p.Org.ID, in.ID, p.SessionID, 100)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &ListOrgSessionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-org-sessions",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/sessions",
		Summary:     "List active interactive sessions across the current organization (owner/admin cookie-only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *ListOrgSessionsInput) (*ListOrgSessionsOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := deps.Auth.ListOrgSessions(ctx, p.Org.ID, in.UserID, p.SessionID, in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &ListOrgSessionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "revoke-all-user-sessions",
		Method:      http.MethodPost,
		Path:        "/api/v1/users/{id}/sessions/revoke-all",
		Summary:     "Force sign-out all active sessions for a member in the current organization (owner/admin cookie-only)",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *RevokeAllUserSessionsBodyInput) (*RevokeAllUserSessionsOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		n, err := deps.Auth.AdminRevokeAllUserSessions(ctx, p.User, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.AuthEvents != nil {
			deps.AuthEvents.BroadcastSessionRevoked(in.ID, "", "", "admin_revoked_all_sessions")
		}
		if in.Body != nil && in.Body.RevokeTokensAndNodes {
			executeUserRevocationCascade(ctx, deps, p.Org.ID, in.ID, "admin_revoked_all_sessions", int(bridge.StatusCodeAuthRevoked))
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.sessions_revoked",
			TargetType: "user",
			TargetID:   in.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"revoked_sessions": n,
			},
		})
		out := &RevokeAllUserSessionsOutput{}
		out.Body.OK = true
		out.Body.RevokedSessions = n
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-auth-sessions",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/sessions",
		Summary:     "List active interactive sessions for the current user (cookie-only)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, _ *struct{}) (*ListAuthSessionsOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := deps.Auth.ListSessions(ctx, p.User.ID, p.SessionID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []auth.SessionInfo{}
		}
		out := &ListAuthSessionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "revoke-auth-session",
		Method:      http.MethodDelete,
		Path:        "/api/v1/auth/sessions/{id}",
		Summary:     "Revoke a specific interactive session by ID (cookie-only)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		ownerID, err := deps.Auth.RevokeSession(ctx, p.User, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.AuthEvents != nil {
			deps.AuthEvents.BroadcastSessionRevoked(ownerID, in.ID, "", "session_revoked")
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "revoke-other-auth-sessions",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/sessions/revoke-others",
		Summary:     "Revoke all interactive sessions for the current user except the active session (cookie-only)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, _ *struct{}) (*RevokeOtherSessionsOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		n, err := deps.Auth.RevokeOtherSessions(ctx, p.User.ID, p.SessionID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.AuthEvents != nil {
			deps.AuthEvents.BroadcastSessionRevoked(p.User.ID, "", p.SessionID, "session_revoked")
		}
		out := &RevokeOtherSessionsOutput{}
		out.Body.OK = true
		out.Body.RevokedSessions = n
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "revoke-current-api-token",
		Method:      http.MethodDelete,
		Path:        "/api/v1/auth/tokens/current",
		Summary:     "Revoke the currently presented Bearer PAT (used by fdbase logout)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, _ *struct{}) (*DeletedOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		if p.AuthMethod != auth.AuthMethodBearer || strings.TrimSpace(p.TokenID) == "" {
			return nil, huma.Error403Forbidden("Bearer API token authentication required")
		}
		if err := deps.Auth.RevokeAPIToken(ctx, p.User, p.TokenID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = p.TokenID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "desktop-oidc-exchange",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/desktop/exchange",
		Summary:     "Exchange a 60s single-use desktop_oidc_code + PKCE code_verifier for an HttpOnly session cookie",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *DesktopExchangeInput) (*DesktopExchangeOutput, error) {
		if deps.OIDC == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "oidc service unavailable")
		}
		meta := metaFromContext(ctx)
		res, err := deps.OIDC.ExchangeDesktopCode(ctx, in.Body.Code, in.Body.CodeVerifier, meta.clientIP, meta.userAgent)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &DesktopExchangeOutput{
			SetCookie: buildSessionCookieHeader(res.SessionToken, res.ExpiresAt, meta.isSecure),
		}
		out.Body.User = res.User
		out.Body.Org = res.Org
		out.Body.SessionID = res.SessionID
		out.Body.ExpiresAt = res.ExpiresAt
		if deps.Auth != nil {
			dt, dtErr := deps.Auth.CreateDesktopToken(ctx, res.User, in.Body.DeviceName, nil, nil)
			if dtErr != nil {
				return nil, mapErr(dtErr)
			}
			out.Body.DesktopToken = dt.RawToken
			out.Body.DesktopTokenID = dt.Token.ID
			out.Body.DesktopTokenExpiresAt = dt.Token.ExpiresAt
			out.Body.DesktopTokenScopes = dt.Token.Scopes
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-web-session-ticket",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/web-ticket",
		Summary:       "Mint a 60s single-use Web Session Ticket from an authenticated Desktop Bearer Token or session",
		Tags:          []string{"Auth"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, _ *struct{}) (*WebSessionTicketOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		meta := metaFromContext(ctx)
		ticket, err := deps.Auth.CreateWebSessionTicket(ctx, p.User, meta.origin)
		if err != nil {
			return nil, mapErr(err)
		}
		return &WebSessionTicketOutput{Body: ticket}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "exchange-web-session-ticket",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/web-ticket/exchange",
		Summary:     "Atomically consume a single-use Web Session Ticket and set an HttpOnly fdbase_session cookie for WebView",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *WebSessionTicketExchangeInput) (*WebSessionTicketExchangeOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		meta := metaFromContext(ctx)
		if allowed, _ := pairLimiter.AllowIP(meta.clientIP); !allowed {
			return nil, huma.NewError(http.StatusTooManyRequests, "too many web ticket exchange attempts")
		}
		res, err := deps.Auth.ExchangeWebSessionTicket(ctx, in.Body.Ticket, meta.clientIP, meta.userAgent)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &WebSessionTicketExchangeOutput{
			SetCookie: buildSessionCookieHeader(res.SessionToken, res.ExpiresAt, meta.isSecure),
		}
		out.Body.User = res.User
		out.Body.Org = res.Org
		out.Body.SessionID = res.SessionID
		out.Body.ExpiresAt = res.ExpiresAt
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-pair-code",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/pair-codes",
		Summary:       "Generate a 120s single-use pair code and fdb://pair URI for passwordless Desktop pairing (cookie-only)",
		Tags:          []string{"Auth"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, _ *struct{}) (*CreatePairCodeOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		meta := metaFromContext(ctx)
		origin := strings.TrimRight(strings.TrimSpace(meta.origin), "/")
		code, expiresAt, err := deps.Auth.CreatePairCode(ctx, p.User, origin)
		if err != nil {
			return nil, mapErr(err)
		}
		q := url.Values{}
		q.Set("origin", origin)
		q.Set("code", code)
		out := &CreatePairCodeOutput{}
		out.Body.Code = code
		out.Body.ExpiresAt = expiresAt
		out.Body.PairURI = "fdb://pair?" + q.Encode()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "preview-pair-code",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/pair-codes/preview",
		Summary:     "Non-consuming preview of a pair code (public, IP rate-limited) for anti-CSRF Desktop confirmation",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *PairCodePreviewInput) (*PairCodePreviewOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		meta := metaFromContext(ctx)
		if allowed, _ := pairLimiter.AllowIP(meta.clientIP); !allowed {
			return nil, huma.NewError(http.StatusTooManyRequests, "too many pair code preview attempts")
		}
		preview, err := deps.Auth.PreviewPairCode(ctx, in.Body.Code)
		if err != nil {
			return nil, mapErr(err)
		}
		return &PairCodePreviewOutput{Body: preview}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "redeem-pair-code",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/pair-codes/redeem",
		Summary:     "Atomically redeem a pair code to issue an HttpOnly session cookie and optionally enroll a personal ComputeNode",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *PairCodeRedeemInput) (*PairCodeRedeemOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		meta := metaFromContext(ctx)
		if allowed, _ := pairLimiter.AllowIP(meta.clientIP); !allowed {
			return nil, huma.NewError(http.StatusTooManyRequests, "too many pair code redeem attempts")
		}
		res, err := deps.Auth.RedeemPairCode(ctx, in.Body.Code, meta.clientIP, meta.userAgent)
		if err != nil {
			return nil, mapErr(err)
		}

		out := &PairCodeRedeemOutput{
			SetCookie: buildSessionCookieHeader(res.SessionToken, res.ExpiresAt, meta.isSecure),
		}
		out.Body.User = res.User
		out.Body.Org = res.Org
		out.Body.SessionID = res.SessionID
		out.Body.ExpiresAt = res.ExpiresAt
		dt, dtErr := deps.Auth.CreateDesktopToken(ctx, res.User, in.Body.DeviceName, nil, nil)
		if dtErr != nil {
			return nil, mapErr(dtErr)
		}
		out.Body.DesktopToken = dt.RawToken
		out.Body.DesktopTokenID = dt.Token.ID
		out.Body.DesktopTokenExpiresAt = dt.Token.ExpiresAt
		out.Body.DesktopTokenScopes = dt.Token.Scopes

		if in.Body.EnrollNode && deps.DevStudio != nil {
			slug := buildPairNodeSlug(res.User.Username, in.Body.DeviceID, in.Body.DeviceName)
			name := strings.TrimSpace(in.Body.DeviceName)
			if name == "" {
				name = slug
			}
			enrolled, eErr := deps.DevStudio.EnrollComputeNode(ctx, devstudio.EnrollComputeNodeInput{
				OrgID:        res.Org.ID,
				ActorUserID:  res.User.ID,
				ActorRole:    res.User.Role,
				Scope:        devstudio.NodeScopePersonal,
				OwnerUserID:  res.User.ID,
				Slug:         slug,
				Name:         name,
				Kind:         devstudio.NodeKindDesktopLocal,
				Transport:    devstudio.NodeTransportReverseWS,
				Capabilities: in.Body.Capabilities,
			})
			if eErr != nil {
				return nil, mapErr(eErr)
			}
			out.Body.Node = enrolled.Node
			out.Body.NodeToken = enrolled.NodeToken
		}

		return out, nil
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "stream-auth-events",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/events",
		Summary:     "Lightweight per-user control-plane SSE stream pushing auth_revoked and session_revoked events",
		Tags:        []string{"Auth"},
		Responses: map[string]*huma.Response{
			"200": {Description: "Server-Sent Events stream for auth_revoked / session_revoked"},
			"401": {Description: "Authentication required"},
		},
	})
}

func handleAuthEvents(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.AuthEvents == nil {
			http.Error(w, "auth events hub unavailable", http.StatusServiceUnavailable)
			return
		}
		var userID, sessionID string
		if p, ok := auth.PrincipalFromContext(r.Context()); ok {
			userID = p.User.ID
			sessionID = p.SessionID
		}
		deps.AuthEvents.ServeSSE(w, r, userID, sessionID)
	}
}

func buildPairNodeSlug(username, deviceID, deviceName string) string {
	clean := func(s string) string {
		s = strings.ToLower(strings.TrimSpace(s))
		s = nonSlugCharsRe.ReplaceAllString(s, "-")
		return strings.Trim(s, "-")
	}
	u := clean(username)
	if u == "" {
		u = "user"
	}
	d := clean(deviceID)
	if d == "" {
		d = clean(deviceName)
	}
	if d == "" {
		d = "desktop"
	}
	slug := "desk-" + u + "-" + d
	if len(slug) > 48 {
		slug = strings.TrimRight(slug[:48], "-")
	}
	if len(slug) < 2 {
		slug = "desk-node"
	}
	return slug
}

func parseOIDCLoopbackPort(raw string) (int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, nil
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1024 || port > 65535 {
		return 0, fmt.Errorf("%w: loopback_port must be an integer between 1024 and 65535", auth.ErrInvalidInput)
	}
	return port, nil
}

func renderDesktopOIDCFallbackHTML(w http.ResponseWriter, origin, code string) {
	q := url.Values{}
	q.Set("origin", origin)
	q.Set("code", code)
	deepLink := "fdb://auth-callback?" + q.Encode()
	escDeepLink := html.EscapeString(deepLink)
	escCode := html.EscapeString(code)
	escOrigin := html.EscapeString(origin)

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Return to FDBase Desktop</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #f4f5f7; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .box { max-width: 420px; width: 90%%; padding: 28px; border: 1px solid #262a33; border-radius: 12px; background: #161920; }
  h1 { font-size: 18px; margin: 0 0 12px; font-weight: 600; }
  p { font-size: 13px; color: #9aa3b2; margin: 0 0 16px; line-height: 1.5; }
  a.btn { display: inline-block; padding: 10px 16px; border-radius: 8px; background: #f4f5f7; color: #0f1115; text-decoration: none; font-size: 13px; font-weight: 600; }
  code { display: block; margin-top: 16px; padding: 10px 12px; border-radius: 8px; background: #0b0d11; border: 1px solid #262a33; font-family: ui-monospace, monospace; font-size: 12px; word-break: break-all; user-select: all; }
</style>
</head>
<body>
  <div class="box">
    <h1>Signed in to %s</h1>
    <p>Open FDBase Desktop to finish signing in. If the app did not open automatically, copy this 60-second code into Desktop.</p>
    <a class="btn" href="%s">Open FDBase Desktop</a>
    <code>%s</code>
  </div>
  <script>window.location.href = %q;</script>
</body>
</html>`, escOrigin, escDeepLink, escCode, deepLink)
}

func handleOIDCLoginV2(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.OIDC == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "oidc service unavailable")
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		redirectURI := oidcCallbackURL(r, deps.Config.PublicURL, slug)
		clientMode := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("client")))
		codeChallenge := strings.TrimSpace(r.URL.Query().Get("code_challenge"))
		loopbackPort, err := parseOIDCLoopbackPort(r.URL.Query().Get("loopback_port"))
		if err != nil {
			writeRawErr(w, err)
			return
		}
		meta := metaFromContext(r.Context())
		res, err := deps.OIDC.StartLoginWithOptions(r.Context(), slug, redirectURI, auth.OIDCStartOptions{
			Client:        clientMode,
			CodeChallenge: codeChallenge,
			LoopbackPort:  loopbackPort,
			Origin:        meta.origin,
		})
		if err != nil {
			writeRawErr(w, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, res.AuthorizationURL, http.StatusFound)
	}
}
