package bootstrap

import (
	"context"
	"errors"

	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// builtinPresetTogglerAdapter bridges P0-3 declarative presets/apply to P0-2's
// BuiltinModuleController without coupling api/extensions directly to bootstrap.
type builtinPresetTogglerAdapter struct {
	ctrl *extruntime.BuiltinModuleController
}

var _ apiext.BuiltinModuleToggler = builtinPresetTogglerAdapter{}

func (a builtinPresetTogglerAdapter) EnableBuiltinModule(ctx context.Context, slug string) error {
	if a.ctrl == nil {
		return nil
	}
	_, err := a.ctrl.SetBuiltinModuleEnabledWithSource(ctx, slug, true, httpx.CurrentActor(ctx).ID, "preset")
	if errors.Is(err, extruntime.ErrPluginNotFound) {
		// Legacy preset slugs excised to external plugins (ADR-0006 Stage 3A) are not compiled into the Cordis container.
		return nil
	}
	return err
}

func (a builtinPresetTogglerAdapter) DisableBuiltinModule(ctx context.Context, slug string) error {
	if a.ctrl == nil {
		return nil
	}
	_, err := a.ctrl.SetBuiltinModuleEnabledWithSource(ctx, slug, false, httpx.CurrentActor(ctx).ID, "preset")
	return err
}

func (a builtinPresetTogglerAdapter) IsBuiltinModuleEnabled(_ context.Context, slug string) (bool, bool) {
	if a.ctrl == nil {
		return false, false
	}
	canonical, ok := a.ctrl.ResolveSlug(slug)
	if !ok {
		return false, false
	}
	return a.ctrl.IsModuleEnabled(canonical), true
}
