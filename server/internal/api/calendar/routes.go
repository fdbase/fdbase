package calendar

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	modcal "github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterErrorMapper(func(err error) int {
		switch {
		case errors.Is(err, modcal.ErrNotFound):
			return http.StatusNotFound
		case errors.Is(err, modcal.ErrInvalidInput),
			errors.Is(err, modcal.ErrUnsafeFeedURL):
			return http.StatusBadRequest
		case errors.Is(err, modcal.ErrForbidden),
			errors.Is(err, modcal.ErrReadOnly):
			return http.StatusForbidden
		case errors.Is(err, modcal.ErrConflict):
			return http.StatusConflict
		case errors.Is(err, modcal.ErrPayloadTooLarge):
			return http.StatusRequestEntityTooLarge
		case errors.Is(err, modcal.ErrDatabaseRequired):
			return http.StatusServiceUnavailable
		default:
			return 0
		}
	})
}

// Handler exposes HTTP routes for optional Tier B mod-calendar under /api/v1/calendar/*.
type Handler struct {
	Auth     *auth.Service
	Store    storage.Store
	Calendar *modcal.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

// RegisterRaw mounts non-JSON streaming endpoints (RFC 5545 .ics export download).
func (h *Handler) RegisterRaw(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodGet, "/api/v1/calendar/calendars/{id}/export.ics", h.handleExportICS)
}

// --- Huma DTOs ---

type ListCalendarsInput struct {
	SpaceSlug string `query:"space_slug"`
	SpaceID   string `query:"space_id"`
}

type ListCalendarsOutput struct {
	Body struct {
		Items []modcal.Calendar `json:"items"`
	}
}

type CreateCalendarBodyInput struct {
	Body struct {
		SpaceSlug   string `json:"space_slug,omitempty"`
		SpaceID     string `json:"space_id,omitempty"`
		Name        string `json:"name" minLength:"1" maxLength:"200"`
		Description string `json:"description,omitempty"`
		ColorToken  string `json:"color_token,omitempty" enum:"accent,info,success,warning,danger,neutral"`
		Timezone    string `json:"timezone,omitempty"`
		Visibility  string `json:"visibility,omitempty" enum:"private,shared,public"`
		Provider    string `json:"provider,omitempty" enum:"local,ics,caldav,google,microsoft,feishu"`
		FeedURL     string `json:"feed_url,omitempty"`
	}
}

type CalendarOutput struct {
	Body modcal.Calendar
}

type CalendarIDInput struct {
	ID string `path:"id"`
}

type UpdateCalendarBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Name        *string `json:"name,omitempty"`
		Description *string `json:"description,omitempty"`
		ColorToken  *string `json:"color_token,omitempty" enum:"accent,info,success,warning,danger,neutral"`
		Timezone    *string `json:"timezone,omitempty"`
		Visibility  *string `json:"visibility,omitempty" enum:"private,shared,public"`
	}
}

type DeleteCalendarOutput struct {
	Body struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
	}
}

type ListEventsInput struct {
	Start            string `query:"start" required:"true"`
	End              string `query:"end" required:"true"`
	CalendarIDs      string `query:"calendar_ids"`
	SpaceSlug        string `query:"space_slug"`
	SpaceID          string `query:"space_id"`
	Timezone         string `query:"timezone"`
	Query            string `query:"q"`
	IncludeCancelled bool   `query:"include_cancelled"`
}

type ListEventsOutput struct {
	Body struct {
		Items       []modcal.EventOccurrence `json:"items"`
		WindowStart string                   `json:"window_start"`
		WindowEnd   string                   `json:"window_end"`
		Timezone    string                   `json:"timezone"`
	}
}

type CreateEventBodyInput struct {
	Body struct {
		CalendarID      string            `json:"calendar_id" minLength:"1"`
		Title           string            `json:"title" minLength:"1" maxLength:"500"`
		Description     string            `json:"description,omitempty"`
		Location        string            `json:"location,omitempty"`
		ConferenceURL   string            `json:"conference_url,omitempty"`
		IsAllDay        bool              `json:"is_all_day,omitempty"`
		Start           string            `json:"start" minLength:"1"`
		End             string            `json:"end" minLength:"1"`
		StartTZ         string            `json:"start_tz,omitempty"`
		EndTZ           string            `json:"end_tz,omitempty"`
		IsFloating      bool              `json:"is_floating,omitempty"`
		RRule           string            `json:"rrule,omitempty"`
		ExDates         []string          `json:"exdates,omitempty"`
		Status          string            `json:"status,omitempty" enum:"confirmed,tentative,cancelled"`
		Transparency    string            `json:"transparency,omitempty" enum:"opaque,transparent"`
		Attendees       []modcal.Attendee `json:"attendees,omitempty"`
		LinkedURIs      []string          `json:"linked_uris,omitempty"`
		ReminderMinutes []int             `json:"reminder_minutes,omitempty"`
		IdempotencyKey  string            `json:"idempotency_key,omitempty"`
	}
}

type EventOutput struct {
	Body modcal.CalendarEvent
}

type EventIDInput struct {
	ID string `path:"id"`
}

type UpdateEventBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Scope           string             `json:"scope,omitempty" enum:"single,series,this_and_following"`
		RecurrenceID    string             `json:"recurrence_id,omitempty"`
		Title           *string            `json:"title,omitempty"`
		Description     *string            `json:"description,omitempty"`
		Location        *string            `json:"location,omitempty"`
		ConferenceURL   *string            `json:"conference_url,omitempty"`
		IsAllDay        *bool              `json:"is_all_day,omitempty"`
		Start           *string            `json:"start,omitempty"`
		End             *string            `json:"end,omitempty"`
		StartTZ         *string            `json:"start_tz,omitempty"`
		EndTZ           *string            `json:"end_tz,omitempty"`
		IsFloating      *bool              `json:"is_floating,omitempty"`
		RRule           *string            `json:"rrule,omitempty"`
		ExDates         *[]string          `json:"exdates,omitempty"`
		Status          *string            `json:"status,omitempty"`
		Transparency    *string            `json:"transparency,omitempty"`
		Attendees       *[]modcal.Attendee `json:"attendees,omitempty"`
		LinkedURIs      *[]string          `json:"linked_uris,omitempty"`
		ReminderMinutes *[]int             `json:"reminder_minutes,omitempty"`
	}
}

type DeleteEventInput struct {
	ID           string `path:"id"`
	Scope        string `query:"scope"`
	RecurrenceID string `query:"recurrence_id"`
}

type DeleteEventOutput struct {
	Body struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
		Scope   string `json:"scope"`
	}
}

type FreeBusyBodyInput struct {
	Body struct {
		CalendarIDs []string `json:"calendar_ids"`
		Start       string   `json:"start" minLength:"1"`
		End         string   `json:"end" minLength:"1"`
		Timezone    string   `json:"timezone,omitempty"`
	}
}

type FreeBusyOutput struct {
	Body modcal.FreeBusyResult
}

type FindSlotsBodyInput struct {
	Body struct {
		CalendarIDs     []string `json:"calendar_ids"`
		Start           string   `json:"start" minLength:"1"`
		End             string   `json:"end" minLength:"1"`
		DurationMinutes int      `json:"duration_minutes" minimum:"5" maximum:"1440"`
		Timezone        string   `json:"timezone,omitempty"`
		WorkdayStart    string   `json:"workday_start,omitempty"`
		WorkdayEnd      string   `json:"workday_end,omitempty"`
		WeekdaysOnly    *bool    `json:"weekdays_only,omitempty"`
		MaxResults      int      `json:"max_results,omitempty" minimum:"1" maximum:"50"`
	}
}

type FindSlotsOutput struct {
	Body modcal.FindSlotsResult
}

type ImportICSBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		ICSContent string `json:"ics_content" minLength:"1"`
		TrustLevel string `json:"trust_level,omitempty" enum:"untrusted_external,internal"`
	}
}

type ImportICSOutput struct {
	Body modcal.ImportICSResult
}

func (h *Handler) checkCalendarAccess(ctx context.Context, cal *modcal.Calendar, perm string) error {
	if cal == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "calendar not found")
	}
	if h.Auth != nil && cal.OrgID != "" && cal.OrgID != httpx.CurrentOrgID(ctx) {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "calendar not found")
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, cal.SpaceID, perm); err != nil {
		return err
	}
	if h.Auth != nil && !modcal.CanAccessPrivateCalendar(cal, httpx.CurrentUserID(ctx), httpx.IsAdminOrOwner(ctx, h.Auth)) {
		return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "private calendar is accessible only to its owner")
	}
	return nil
}

func (h *Handler) checkEventAccess(ctx context.Context, ev *modcal.CalendarEvent, perm string) error {
	if ev == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "event not found")
	}
	if h.Auth != nil && ev.OrgID != "" && ev.OrgID != httpx.CurrentOrgID(ctx) {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "event not found")
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, ev.SpaceID, perm); err != nil {
		return err
	}
	if h.Auth != nil && h.Calendar != nil {
		cal, err := h.Calendar.GetCalendar(ctx, ev.CalendarID)
		if err != nil {
			return httpx.MapErr(err)
		}
		if !modcal.CanAccessPrivateCalendar(cal, httpx.CurrentUserID(ctx), httpx.IsAdminOrOwner(ctx, h.Auth)) {
			return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "private calendar event is accessible only to its owner")
		}
	}
	return nil
}

func (h *Handler) resolveAuthorizedSpaces(ctx context.Context, spaceID, spaceSlug string) ([]string, error) {
	if strings.TrimSpace(spaceID) != "" || strings.TrimSpace(spaceSlug) != "" {
		resolvedID, err := httpx.ResolveSpaceID(ctx, h.Store, spaceID, spaceSlug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if resolvedID == "" {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, resolvedID, auth.PermRead); err != nil {
			return nil, err
		}
		return []string{resolvedID}, nil
	}
	spaces, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(spaces))
	for _, sp := range spaces {
		ids = append(ids, sp.ID)
	}
	return ids, nil
}

func (h *Handler) authorizeCalendarIDs(ctx context.Context, requested []string) ([]string, error) {
	orgID := httpx.CurrentOrgID(ctx)
	if len(requested) == 0 {
		spaceIDs, err := h.resolveAuthorizedSpaces(ctx, "", "")
		if err != nil {
			return nil, err
		}
		cals, err := h.Calendar.ListCalendars(ctx, orgID, spaceIDs)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := make([]string, 0, len(cals))
		viewerID := httpx.CurrentUserID(ctx)
		isAdmin := httpx.IsAdminOrOwner(ctx, h.Auth)
		for i := range cals {
			if h.Auth != nil && !modcal.CanAccessPrivateCalendar(&cals[i], viewerID, isAdmin) {
				continue
			}
			out = append(out, cals[i].ID)
		}
		return out, nil
	}
	out := make([]string, 0, len(requested))
	for _, cid := range requested {
		cid = strings.TrimSpace(cid)
		if cid == "" {
			continue
		}
		cal, err := h.Calendar.GetCalendar(ctx, cid)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCalendarAccess(ctx, cal, auth.PermRead); err != nil {
			return nil, err
		}
		out = append(out, cal.ID)
	}
	return out, nil
}

// RegisterHuma mounts all structured JSON calendar endpoints on Huma v2.
func (h *Handler) RegisterHuma(api huma.API) {
	// 1. GET /api/v1/calendar/calendars
	huma.Register(api, huma.Operation{
		OperationID: "calendar-list-calendars",
		Method:      http.MethodGet,
		Path:        "/api/v1/calendar/calendars",
		Summary:     "List calendars accessible in caller spaces (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *ListCalendarsInput) (*ListCalendarsOutput, error) {
		out := &ListCalendarsOutput{}
		out.Body.Items = []modcal.Calendar{}
		if h.Calendar == nil {
			return out, nil
		}
		spaceIDs, err := h.resolveAuthorizedSpaces(ctx, in.SpaceID, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		items, err := h.Calendar.ListCalendars(ctx, httpx.CurrentOrgID(ctx), spaceIDs)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			viewerID := httpx.CurrentUserID(ctx)
			isAdmin := httpx.IsAdminOrOwner(ctx, h.Auth)
			visible := make([]modcal.Calendar, 0, len(items))
			for i := range items {
				if h.Auth != nil && !modcal.CanAccessPrivateCalendar(&items[i], viewerID, isAdmin) {
					continue
				}
				visible = append(visible, items[i])
			}
			out.Body.Items = visible
		}
		return out, nil
	})

	// 2. POST /api/v1/calendar/calendars
	huma.Register(api, huma.Operation{
		OperationID:   "calendar-create-calendar",
		Method:        http.MethodPost,
		Path:          "/api/v1/calendar/calendars",
		DefaultStatus: http.StatusCreated,
		Summary:       "Create a calendar in a space (mod-calendar)",
		Tags:          []string{"Calendar"},
	}, func(ctx context.Context, in *CreateCalendarBodyInput) (*CalendarOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		slug := strings.TrimSpace(in.Body.SpaceSlug)
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID == "" && slug == "" {
			slug = "org-all"
		}
		resolvedSpaceID, err := httpx.ResolveSpaceID(ctx, h.Store, spaceID, slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if resolvedSpaceID == "" {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, resolvedSpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		cal, err := h.Calendar.CreateCalendar(ctx, modcal.CreateCalendarInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     resolvedSpaceID,
			OwnerID:     httpx.CurrentUserID(ctx),
			Name:        in.Body.Name,
			Description: in.Body.Description,
			ColorToken:  in.Body.ColorToken,
			Timezone:    in.Body.Timezone,
			Visibility:  in.Body.Visibility,
			Provider:    in.Body.Provider,
			FeedURL:     in.Body.FeedURL,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CalendarOutput{Body: *cal}, nil
	})

	// 3. GET /api/v1/calendar/calendars/{id}
	huma.Register(api, huma.Operation{
		OperationID: "calendar-get-calendar",
		Method:      http.MethodGet,
		Path:        "/api/v1/calendar/calendars/{id}",
		Summary:     "Get calendar details by ID (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *CalendarIDInput) (*CalendarOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cal, err := h.Calendar.GetCalendar(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCalendarAccess(ctx, cal, auth.PermRead); err != nil {
			return nil, err
		}
		return &CalendarOutput{Body: *cal}, nil
	})

	// 4. PATCH /api/v1/calendar/calendars/{id}
	huma.Register(api, huma.Operation{
		OperationID: "calendar-update-calendar",
		Method:      http.MethodPatch,
		Path:        "/api/v1/calendar/calendars/{id}",
		Summary:     "Update calendar metadata (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *UpdateCalendarBodyInput) (*CalendarOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cur, err := h.Calendar.GetCalendar(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCalendarAccess(ctx, cur, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Calendar.UpdateCalendar(ctx, cur.ID, modcal.UpdateCalendarInput{
			Name:        in.Body.Name,
			Description: in.Body.Description,
			ColorToken:  in.Body.ColorToken,
			Timezone:    in.Body.Timezone,
			Visibility:  in.Body.Visibility,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CalendarOutput{Body: *updated}, nil
	})

	// 5. DELETE /api/v1/calendar/calendars/{id}
	huma.Register(api, huma.Operation{
		OperationID: "calendar-delete-calendar",
		Method:      http.MethodDelete,
		Path:        "/api/v1/calendar/calendars/{id}",
		Summary:     "Soft-delete a calendar and its occurrences (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *CalendarIDInput) (*DeleteCalendarOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cur, err := h.Calendar.GetCalendar(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCalendarAccess(ctx, cur, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Calendar.DeleteCalendar(ctx, cur.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DeleteCalendarOutput{}
		out.Body.Deleted = true
		out.Body.ID = cur.ID
		return out, nil
	})

	// 6. GET /api/v1/calendar/events
	huma.Register(api, huma.Operation{
		OperationID: "calendar-list-events",
		Method:      http.MethodGet,
		Path:        "/api/v1/calendar/events",
		Summary:     "Query expanded calendar event occurrences within a bounded time window (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *ListEventsInput) (*ListEventsOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		loc, tzName, err := modcal.ValidateTimezone(in.Timezone)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		winStart, err := modcal.ParseWindowBound(in.Start, loc, false)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		winEnd, err := modcal.ParseWindowBound(in.End, loc, true)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		spaceIDs, err := h.resolveAuthorizedSpaces(ctx, in.SpaceID, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if len(spaceIDs) == 0 {
			out := &ListEventsOutput{}
			out.Body.Items = []modcal.EventOccurrence{}
			out.Body.WindowStart = winStart.UTC().Format(time.RFC3339)
			out.Body.WindowEnd = winEnd.UTC().Format(time.RFC3339)
			out.Body.Timezone = tzName
			return out, nil
		}
		spaceSet := make(map[string]bool, len(spaceIDs))
		for _, sid := range spaceIDs {
			spaceSet[sid] = true
		}
		var calIDs []string
		if strings.TrimSpace(in.CalendarIDs) != "" {
			var parsedIDs []string
			for _, part := range strings.Split(in.CalendarIDs, ",") {
				id := strings.TrimSpace(part)
				if id != "" {
					if _, uErr := uuid.Parse(id); uErr != nil {
						return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", fmt.Sprintf("invalid calendar_id %q", id))
					}
					parsedIDs = append(parsedIDs, id)
				}
			}
			for _, cid := range parsedIDs {
				cal, cErr := h.Calendar.GetCalendar(ctx, cid)
				if cErr != nil {
					return nil, httpx.MapErr(cErr)
				}
				if err := h.checkCalendarAccess(ctx, cal, auth.PermRead); err != nil {
					return nil, err
				}
				if !spaceSet[cal.SpaceID] {
					return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "calendar is outside requested space scope")
				}
				calIDs = append(calIDs, cal.ID)
			}
		}
		items, err := h.Calendar.ListEvents(ctx, modcal.ListEventsFilter{
			OrgID:            httpx.CurrentOrgID(ctx),
			SpaceIDs:         spaceIDs,
			CalendarIDs:      calIDs,
			Start:            winStart,
			End:              winEnd,
			Timezone:         tzName,
			Query:            in.Query,
			IncludeCancelled: in.IncludeCancelled,
			FilterPrivate:    h.Auth != nil,
			ViewerUserID:     httpx.CurrentUserID(ctx),
			ViewerIsAdmin:    httpx.IsAdminOrOwner(ctx, h.Auth),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modcal.EventOccurrence{}
		}
		out := &ListEventsOutput{}
		out.Body.Items = items
		out.Body.WindowStart = winStart.UTC().Format(time.RFC3339)
		out.Body.WindowEnd = winEnd.UTC().Format(time.RFC3339)
		out.Body.Timezone = tzName
		return out, nil
	})

	// 7. POST /api/v1/calendar/events
	huma.Register(api, huma.Operation{
		OperationID:   "calendar-create-event",
		Method:        http.MethodPost,
		Path:          "/api/v1/calendar/events",
		DefaultStatus: http.StatusCreated,
		Summary:       "Create a standalone or recurring calendar event (mod-calendar)",
		Tags:          []string{"Calendar"},
	}, func(ctx context.Context, in *CreateEventBodyInput) (*EventOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cal, err := h.Calendar.GetCalendar(ctx, in.Body.CalendarID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCalendarAccess(ctx, cal, auth.PermWrite); err != nil {
			return nil, err
		}
		ev, err := h.Calendar.CreateEvent(ctx, modcal.CreateEventInput{
			OrgID:           httpx.CurrentOrgID(ctx),
			SpaceID:         cal.SpaceID,
			CalendarID:      cal.ID,
			Title:           in.Body.Title,
			Description:     in.Body.Description,
			Location:        in.Body.Location,
			ConferenceURL:   in.Body.ConferenceURL,
			IsAllDay:        in.Body.IsAllDay,
			Start:           in.Body.Start,
			End:             in.Body.End,
			StartTZ:         in.Body.StartTZ,
			EndTZ:           in.Body.EndTZ,
			IsFloating:      in.Body.IsFloating,
			RRule:           in.Body.RRule,
			ExDates:         in.Body.ExDates,
			Status:          in.Body.Status,
			Transparency:    in.Body.Transparency,
			Attendees:       in.Body.Attendees,
			LinkedURIs:      in.Body.LinkedURIs,
			ReminderMinutes: in.Body.ReminderMinutes,
			IdempotencyKey:  in.Body.IdempotencyKey,
			CreatedBy:       httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &EventOutput{Body: *ev}, nil
	})

	// 8. GET /api/v1/calendar/events/{id}
	huma.Register(api, huma.Operation{
		OperationID: "calendar-get-event",
		Method:      http.MethodGet,
		Path:        "/api/v1/calendar/events/{id}",
		Summary:     "Get a calendar event by ID (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *EventIDInput) (*EventOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		ev, err := h.Calendar.GetEvent(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkEventAccess(ctx, ev, auth.PermRead); err != nil {
			return nil, err
		}
		return &EventOutput{Body: *ev}, nil
	})

	// 9. PATCH /api/v1/calendar/events/{id}
	huma.Register(api, huma.Operation{
		OperationID: "calendar-update-event",
		Method:      http.MethodPatch,
		Path:        "/api/v1/calendar/events/{id}",
		Summary:     "Update a calendar event (single instance, entire series, or this-and-following) (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *UpdateEventBodyInput) (*EventOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cur, err := h.Calendar.GetEvent(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkEventAccess(ctx, cur, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Calendar.UpdateEvent(ctx, cur.ID, modcal.UpdateEventInput{
			Scope:           in.Body.Scope,
			RecurrenceID:    in.Body.RecurrenceID,
			Title:           in.Body.Title,
			Description:     in.Body.Description,
			Location:        in.Body.Location,
			ConferenceURL:   in.Body.ConferenceURL,
			IsAllDay:        in.Body.IsAllDay,
			Start:           in.Body.Start,
			End:             in.Body.End,
			StartTZ:         in.Body.StartTZ,
			EndTZ:           in.Body.EndTZ,
			IsFloating:      in.Body.IsFloating,
			RRule:           in.Body.RRule,
			ExDates:         in.Body.ExDates,
			Status:          in.Body.Status,
			Transparency:    in.Body.Transparency,
			Attendees:       in.Body.Attendees,
			LinkedURIs:      in.Body.LinkedURIs,
			ReminderMinutes: in.Body.ReminderMinutes,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &EventOutput{Body: *updated}, nil
	})

	// 10. DELETE /api/v1/calendar/events/{id}
	huma.Register(api, huma.Operation{
		OperationID: "calendar-delete-event",
		Method:      http.MethodDelete,
		Path:        "/api/v1/calendar/events/{id}",
		Summary:     "Delete a calendar event or single recurring occurrence (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *DeleteEventInput) (*DeleteEventOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cur, err := h.Calendar.GetEvent(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkEventAccess(ctx, cur, auth.PermWrite); err != nil {
			return nil, err
		}
		scope := strings.TrimSpace(in.Scope)
		if scope == "" {
			if strings.TrimSpace(in.RecurrenceID) != "" {
				scope = modcal.ScopeSingle
			} else {
				scope = modcal.ScopeSeries
			}
		}
		if err := h.Calendar.DeleteEvent(ctx, cur.ID, scope, in.RecurrenceID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DeleteEventOutput{}
		out.Body.Deleted = true
		out.Body.ID = cur.ID
		out.Body.Scope = scope
		return out, nil
	})

	// 11. POST /api/v1/calendar/freebusy
	huma.Register(api, huma.Operation{
		OperationID: "calendar-freebusy",
		Method:      http.MethodPost,
		Path:        "/api/v1/calendar/freebusy",
		Summary:     "Query opaque FreeBusy intervals without leaking event titles or descriptions (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *FreeBusyBodyInput) (*FreeBusyOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		loc, tzName, err := modcal.ValidateTimezone(in.Body.Timezone)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		start, err := modcal.ParseWindowBound(in.Body.Start, loc, false)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		end, err := modcal.ParseWindowBound(in.Body.End, loc, true)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		calIDs, err := h.authorizeCalendarIDs(ctx, in.Body.CalendarIDs)
		if err != nil {
			return nil, err
		}
		res, err := h.Calendar.FreeBusy(ctx, modcal.FreeBusyInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			CalendarIDs: calIDs,
			Start:       start,
			End:         end,
			Timezone:    tzName,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &FreeBusyOutput{Body: *res}, nil
	})

	// 12. POST /api/v1/calendar/find-slots
	huma.Register(api, huma.Operation{
		OperationID: "calendar-find-slots",
		Method:      http.MethodPost,
		Path:        "/api/v1/calendar/find-slots",
		Summary:     "Deterministically find available meeting slots respecting working hours and timezone (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *FindSlotsBodyInput) (*FindSlotsOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		loc, tzName, err := modcal.ValidateTimezone(in.Body.Timezone)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		start, err := modcal.ParseWindowBound(in.Body.Start, loc, false)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		end, err := modcal.ParseWindowBound(in.Body.End, loc, true)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		calIDs, err := h.authorizeCalendarIDs(ctx, in.Body.CalendarIDs)
		if err != nil {
			return nil, err
		}
		res, err := h.Calendar.FindSlots(ctx, modcal.FindSlotsInput{
			OrgID:           httpx.CurrentOrgID(ctx),
			CalendarIDs:     calIDs,
			Start:           start,
			End:             end,
			DurationMinutes: in.Body.DurationMinutes,
			Timezone:        tzName,
			WorkdayStart:    in.Body.WorkdayStart,
			WorkdayEnd:      in.Body.WorkdayEnd,
			WeekdaysOnly:    in.Body.WeekdaysOnly,
			MaxResults:      in.Body.MaxResults,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &FindSlotsOutput{Body: *res}, nil
	})

	// 13. POST /api/v1/calendar/calendars/{id}/import-ics
	huma.Register(api, huma.Operation{
		OperationID: "calendar-import-ics",
		Method:      http.MethodPost,
		Path:        "/api/v1/calendar/calendars/{id}/import-ics",
		Summary:     "Import RFC 5545 .ics events into a calendar with untrusted-text sanitization (mod-calendar)",
		Tags:        []string{"Calendar"},
	}, func(ctx context.Context, in *ImportICSBodyInput) (*ImportICSOutput, error) {
		if h.Calendar == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "calendar module unavailable")
		}
		cal, err := h.Calendar.GetCalendar(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCalendarAccess(ctx, cal, auth.PermWrite); err != nil {
			return nil, err
		}
		trustLevel := modcal.TrustUntrustedExternal
		if in.Body.TrustLevel == modcal.TrustInternal && httpx.IsAdminOrOwner(ctx, h.Auth) {
			trustLevel = modcal.TrustInternal
		}
		res, err := h.Calendar.ImportICS(ctx, cal.ID, in.Body.ICSContent, trustLevel, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ImportICSOutput{Body: *res}, nil
	})
}

// 14. GET /api/v1/calendar/calendars/{id}/export.ics
func (h *Handler) handleExportICS(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if h.Calendar == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "calendar module unavailable")
		return
	}
	calID := strings.TrimSpace(chi.URLParam(r, "id"))
	cal, err := h.Calendar.GetCalendar(ctx, calID)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if err := h.checkCalendarAccess(ctx, cal, auth.PermRead); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	loc, _ := modcal.LoadLocationSafe(cal.Timezone)
	var startPtr, endPtr *time.Time
	if rawStart := strings.TrimSpace(r.URL.Query().Get("start")); rawStart != "" {
		t, err := modcal.ParseWindowBound(rawStart, loc, false)
		if err != nil {
			httpx.WriteHumaOrPlainErr(w, httpx.MapErr(err))
			return
		}
		startPtr = &t
	}
	if rawEnd := strings.TrimSpace(r.URL.Query().Get("end")); rawEnd != "" {
		t, err := modcal.ParseWindowBound(rawEnd, loc, true)
		if err != nil {
			httpx.WriteHumaOrPlainErr(w, httpx.MapErr(err))
			return
		}
		endPtr = &t
	}
	icsText, _, err := h.Calendar.ExportICS(ctx, cal.ID, startPtr, endPtr)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	safeName := sanitizeICSFilename(cal.Name)
	w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.ics"`, safeName))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(icsText))
}

func sanitizeICSFilename(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-_")
	if res == "" {
		return "calendar"
	}
	return res
}
