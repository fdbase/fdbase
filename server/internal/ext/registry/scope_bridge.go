package registry

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// RegisterInScope registers a v1 Go extsdk.Extension into the Registry and binds its
// full lifecycle (registry entry, EventHandler subscriptions, and ToolExtension tools)
// to Cordis runtime.Scope s so s.Dispose(ctx) cleans up every registration with zero leaks.
func (r *Registry) RegisterInScope(s *runtime.Scope, ext extsdk.Extension) error {
	if s == nil {
		return errors.New("registry: runtime scope is nil")
	}
	if err := r.Register(ext); err != nil {
		return err
	}
	m := ext.Manifest()
	slug := m.Slug
	s.Defer(func(context.Context) error {
		_ = r.Unregister(slug)
		return nil
	})

	// Bridge v1 EventHandler subscriptions into the Cordis Scope EventBus.
	if eh, ok := ext.(extsdk.EventHandler); ok && m.Events != nil {
		for _, pat := range m.Events.Subscribes {
			s.OnEvent(pat, eh.OnEvent)
		}
	}

	// Bridge v1 ToolExtension tools into the unified O(1) ToolRegistry.
	if te, ok := ext.(extsdk.ToolExtension); ok {
		for _, def := range te.Tools() {
			toolName := def.Name
			spec := extsdk.ToolSpec{
				Name:        def.Name,
				Description: def.Description,
				PluginSlug:  slug,
				RiskLevel:   def.RiskLevel,
				ReadOnly:    def.RiskLevel == extsdk.RiskL0,
				InputSchema: def.InputSchema,
			}
			if _, err := s.RegisterToolE(spec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				var args map[string]any
				if len(req.Arguments) > 0 {
					_ = json.Unmarshal(req.Arguments, &args)
				}
				res, err := te.Invoke(ctx, extsdk.ToolCallRequest{
					ToolName:  toolName,
					Arguments: args,
					SpaceSlug: req.SpaceSlug,
					ActorID:   req.Principal.UserID,
				})
				if err != nil {
					return nil, err
				}
				var rawData json.RawMessage
				if res.Data != nil {
					rawData, _ = json.Marshal(res.Data)
				}
				return &extsdk.ToolResult{
					Content:   res.Content,
					Data:      rawData,
					IsError:   res.IsError,
					NeedsHITL: res.NeedsHITL,
				}, nil
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

// RegisterManifestInScope registers a standalone external plugin manifest into the Registry
// and attaches a LIFO disposer to s so s.Dispose(ctx) automatically unregisters it.
func (r *Registry) RegisterManifestInScope(s *runtime.Scope, manifest *extsdk.Manifest, probe HealthProbe) error {
	if s == nil {
		return errors.New("registry: runtime scope is nil")
	}
	if err := r.RegisterManifest(manifest, probe); err != nil {
		return err
	}
	slug := manifest.Slug
	s.Defer(func(context.Context) error {
		_ = r.Unregister(slug)
		return nil
	})
	return nil
}

// UpsertManifestInScope upserts a standalone external plugin manifest into the Registry
// and attaches a LIFO disposer to s so s.Dispose(ctx) automatically unregisters it.
func (r *Registry) UpsertManifestInScope(s *runtime.Scope, manifest *extsdk.Manifest, probe HealthProbe) error {
	if s == nil {
		return errors.New("registry: runtime scope is nil")
	}
	if err := r.UpsertManifest(manifest, probe); err != nil {
		return err
	}
	slug := manifest.Slug
	s.Defer(func(context.Context) error {
		_ = r.Unregister(slug)
		return nil
	})
	return nil
}
