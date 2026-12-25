package server

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// BuiltinModuleRouteSpec binds a built-in L3 module slug to a stateless RouteRegistrar
// used to match HTTP routes for dynamic module-disabled gating (404 MODULE_DISABLED).
type BuiltinModuleRouteSpec struct {
	Slug      string
	Registrar httpx.RouteRegistrar
}

var dynamicModuleCompressibleMIME = []string{
	"text/html",
	"text/css",
	"text/plain",
	"text/javascript",
	"application/javascript",
	"application/json",
	"application/problem+json",
	"application/openapi+json",
	"application/vnd.oai.openapi+json",
	"image/svg+xml",
}

func attachBuiltinModuleGate(r chi.Router, cfg ShellConfig) *dynamicBuiltinModuleGate {
	if cfg.BuiltinModules == nil {
		return nil
	}
	gate := newDynamicBuiltinModuleGate(cfg)
	r.Use(gate.Middleware)
	unsub := cfg.BuiltinModules.OnChange(gate.RebuildActiveRouter)
	if cfg.Container != nil {
		cfg.Container.RootScope().Defer(func(context.Context) error {
			unsub()
			return nil
		})
	}
	return gate
}

type dynamicBuiltinModuleGate struct {
	cfg           ShellConfig
	ctrl          *extruntime.BuiltinModuleController
	orderedSlugs  []string
	knownMatchers map[string]chi.Router
	activeRouter  atomic.Pointer[chi.Router]
	baseOpenAPI   atomic.Pointer[huma.OpenAPI]
	moduleOpenAPI atomic.Pointer[huma.OpenAPI]
	openAPIJSON   atomic.Pointer[[]byte]
	openAPIYAML   atomic.Pointer[[]byte]
}

func newDynamicBuiltinModuleGate(cfg ShellConfig) *dynamicBuiltinModuleGate {
	g := &dynamicBuiltinModuleGate{
		cfg:           cfg,
		ctrl:          cfg.BuiltinModules,
		knownMatchers: make(map[string]chi.Router),
	}
	noop := func(http.ResponseWriter, *http.Request) {}
	ensureMatcher := func(slug string) chi.Router {
		if m, ok := g.knownMatchers[slug]; ok {
			return m
		}
		m := chi.NewRouter()
		m.HandleFunc("/api/v1/ext/routes/"+slug, noop)
		m.HandleFunc("/api/v1/ext/routes/"+slug+"/*", noop)
		g.knownMatchers[slug] = m
		return m
	}

	for _, slug := range cfg.BuiltinModules.KnownToggleableSlugs() {
		ensureMatcher(slug)
	}
	for _, spec := range cfg.BuiltinModuleRoutes {
		slug := strings.TrimSpace(spec.Slug)
		if slug == "" || spec.Registrar == nil {
			continue
		}
		if canonical, ok := cfg.BuiltinModules.ResolveSlug(slug); ok {
			slug = canonical
		}
		m := ensureMatcher(slug)
		tmp := chi.NewRouter()
		humaCfg := huma.DefaultConfig("FDBase Module Matcher", config.Version)
		humaCfg.OpenAPIPath = ""
		humaCfg.DocsPath = ""
		humaCfg.SchemasPath = ""
		humaAPI := humachi.New(tmp, humaCfg)
		spec.Registrar.RegisterHuma(humaAPI)
		spec.Registrar.RegisterRaw(tmp, func(method, pattern string, _ http.HandlerFunc) {
			tmp.MethodFunc(method, pattern, noop)
		})
		_ = chi.Walk(tmp, func(_ string, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
			m.HandleFunc(route, noop)
			return nil
		})
	}
	g.orderedSlugs = make([]string, 0, len(g.knownMatchers))
	for slug := range g.knownMatchers {
		g.orderedSlugs = append(g.orderedSlugs, slug)
	}
	sort.Strings(g.orderedSlugs)
	g.RebuildActiveRouter()
	return g
}

func (g *dynamicBuiltinModuleGate) AttachOpenAPI(baseAPI huma.API) {
	if g == nil || baseAPI == nil {
		return
	}
	g.baseOpenAPI.Store(baseAPI.OpenAPI())
	g.rebuildOpenAPISnapshot()
}

func (g *dynamicBuiltinModuleGate) RebuildActiveRouter() {
	if g == nil || g.cfg.ActiveModuleRegistrars == nil {
		return
	}
	registrars := g.cfg.ActiveModuleRegistrars()
	sub, modSpec := buildDynamicModuleSubRouter(g.cfg, registrars)
	g.activeRouter.Store(&sub)
	g.moduleOpenAPI.Store(modSpec)
	g.rebuildOpenAPISnapshot()
}

func (g *dynamicBuiltinModuleGate) rebuildOpenAPISnapshot() {
	base := g.baseOpenAPI.Load()
	if base == nil {
		return
	}
	merged := *base
	merged.Paths = make(map[string]*huma.PathItem, len(base.Paths))
	for k, v := range base.Paths {
		merged.Paths[k] = v
	}
	var mergedComp huma.Components
	if base.Components != nil {
		mergedComp = *base.Components
	}
	schemas := huma.NewMapRegistry("#/components/schemas/", huma.DefaultSchemaNamer)
	if base.Components != nil && base.Components.Schemas != nil {
		for name, s := range base.Components.Schemas.Map() {
			schemas.Map()[name] = s
		}
	}
	if mod := g.moduleOpenAPI.Load(); mod != nil {
		for k, v := range mod.Paths {
			if _, exists := merged.Paths[k]; !exists {
				merged.Paths[k] = v
			}
		}
		if mod.Components != nil && mod.Components.Schemas != nil {
			for name, s := range mod.Components.Schemas.Map() {
				if _, exists := schemas.Map()[name]; !exists {
					schemas.Map()[name] = s
				}
			}
		}
	}
	mergedComp.Schemas = schemas
	merged.Components = &mergedComp
	if rawJSON, err := merged.MarshalJSON(); err == nil && len(rawJSON) > 0 {
		g.openAPIJSON.Store(&rawJSON)
	}
	if rawYAML, err := merged.YAML(); err == nil && len(rawYAML) > 0 {
		g.openAPIYAML.Store(&rawYAML)
	}
}

func buildDynamicModuleSubRouter(cfg ShellConfig, registrars []httpx.RouteRegistrar) (chi.Router, *huma.OpenAPI) {
	sub := chi.NewRouter()
	if len(registrars) == 0 {
		return sub, nil
	}
	var pluginPublicRoutes []httpx.PublicRoute
	for _, reg := range registrars {
		if decl, ok := reg.(httpx.PublicRouteDeclarer); ok && decl != nil {
			pluginPublicRoutes = append(pluginPublicRoutes, decl.PublicRoutes()...)
		}
	}
	var modOpenAPI *huma.OpenAPI
	sub.Group(func(apiRouter chi.Router) {
		apiRouter.Use(middleware.Timeout(60 * time.Second))
		apiRouter.Use(middleware.Compress(5, dynamicModuleCompressibleMIME...))
		apiRouter.Use(httpx.CaptureServerErrorBody())
		if cfg.Auth != nil {
			apiRouter.Use(apiAuthGate(cfg.Auth, cfg.Config.PublicURL, cfg.Config.SetupToken, cfg.Config.TrustedProxies, pluginPublicRoutes))
		}
		humaCfg := huma.DefaultConfig("FDBase Module API", config.Version)
		humaCfg.OpenAPIPath = ""
		humaCfg.DocsPath = ""
		humaCfg.SchemasPath = ""
		api := humachi.New(apiRouter, humaCfg)
		for _, reg := range registrars {
			if reg != nil {
				reg.RegisterHuma(api)
			}
		}
		modOpenAPI = api.OpenAPI()
	})
	mountStreaming := func(method, pattern string, handler http.HandlerFunc) {
		if cfg.Auth != nil {
			sub.With(auth.RequireAuth(cfg.Auth, cfg.Config.PublicURL, cfg.Config.TrustedProxies...)).MethodFunc(method, pattern, handler)
		} else {
			sub.MethodFunc(method, pattern, handler)
		}
	}
	for _, reg := range registrars {
		if reg != nil {
			reg.RegisterRaw(sub, mountStreaming)
		}
	}
	return sub, modOpenAPI
}

func (g *dynamicBuiltinModuleGate) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if r.Method == http.MethodGet {
			if path == "/openapi.json" {
				if raw := g.openAPIJSON.Load(); raw != nil && len(*raw) > 0 {
					w.Header().Set("Content-Type", "application/openapi+json")
					_, _ = w.Write(*raw)
					return
				}
			} else if path == "/openapi.yaml" {
				if raw := g.openAPIYAML.Load(); raw != nil && len(*raw) > 0 {
					w.Header().Set("Content-Type", "application/openapi+yaml")
					_, _ = w.Write(*raw)
					return
				}
			}
		}
		if activePtr := g.activeRouter.Load(); activePtr != nil && *activePtr != nil {
			active := *activePtr
			tctx := chi.NewRouteContext()
			if active.Match(tctx, r.Method, path) {
				subCtx := context.WithValue(r.Context(), chi.RouteCtxKey, chi.NewRouteContext())
				active.ServeHTTP(w, r.WithContext(subCtx))
				return
			}
		}
		if strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/apps/") {
			if disabled := g.ctrl.DisabledModuleSlugs(); len(disabled) > 0 {
				for _, slug := range g.orderedSlugs {
					if !disabled[slug] {
						continue
					}
					tctx := chi.NewRouteContext()
					if m := g.knownMatchers[slug]; m != nil && m.Match(tctx, r.Method, path) {
						httpx.WriteCodedStatusError(w, http.StatusNotFound, "MODULE_DISABLED", fmt.Sprintf("module %q is disabled", slug))
						return
					}
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
