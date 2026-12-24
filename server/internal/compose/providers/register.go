package providers

import (
	"context"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// CoreDeps bundles core microkernel and optional module services for registering built-in search & resolve providers.
type CoreDeps struct {
	Auth          *auth.Service
	Store         storage.Store
	KBVFS              *kb.VFSService
	KBSearch           *kb.SearchService
	KBEmbedder         contracts.QueryEmbedder
	KBPathACL          contracts.KBPathACLChecker
	KBCollectionLookup contracts.KBCollectionLookup
	KBGapLookup        contracts.KBGapLookup
	ChunkIndex         contracts.ChunkIndexStore
	Tables        *tables.Store
	Approvals     *approvals.Service
	Conversations *conversations.Service
	// Optional hook injected when mod-projects is active.
	CheckProjectIDAccess func(ctx context.Context, projectID string) error
}

// RegisterCoreInScope binds all core microkernel SearchProviders and ResourceResolvers
// onto Cordis Scope s (automatically cleaned up on Scope.Dispose).
func RegisterCoreInScope(s *extruntime.Scope, d CoreDeps) {
	if s == nil {
		return
	}
	if d.KBSearch != nil {
		s.RegisterSearchProvider(&KBSearchProvider{KBSearch: d.KBSearch, VFS: d.KBVFS, Embedder: d.KBEmbedder}, extruntime.WithSearchKinds("documents"), extruntime.WithSearchPriority(90))
	}
	if d.Tables != nil {
		s.RegisterSearchProvider(&TablesSearchProvider{Tables: d.Tables}, extruntime.WithSearchKinds("tables"), extruntime.WithSearchPriority(85))
		s.RegisterSearchProvider(&TableRecordsSearchProvider{Tables: d.Tables, Auth: d.Auth}, extruntime.WithSearchKinds("records"), extruntime.WithSearchPriority(80))
	}
	if d.Conversations != nil {
		s.RegisterSearchProvider(&ConversationsSearchProvider{Conversations: d.Conversations}, extruntime.WithSearchKinds("conversations"), extruntime.WithSearchPriority(70))
	}
	if d.Approvals != nil {
		s.RegisterSearchProvider(&ApprovalsSearchProvider{Approvals: d.Approvals}, extruntime.WithSearchKinds("approvals"), extruntime.WithSearchPriority(65))
	}

	// Core fdb:// resolvers.
	if d.KBVFS != nil {
		s.RegisterResolver([]string{"vfs", "kb"}, &VFSFileResolver{Store: d.Store, VFS: d.KBVFS})
		s.RegisterResolver([]string{"kb"}, &KBDocResolver{
			Store:            d.Store,
			Auth:             d.Auth,
			VFS:              d.KBVFS,
			PathACL:          d.KBPathACL,
			CollectionLookup: d.KBCollectionLookup,
			GapLookup:        d.KBGapLookup,
		})
	}
	if d.Tables != nil {
		s.RegisterResolver([]string{"tables"}, &TablesResolver{Store: d.Store, Auth: d.Auth, Tables: d.Tables})
	}
	if d.Conversations != nil {
		s.RegisterResolver([]string{"conversations", "chat", "conv"}, &ConversationsResolver{
			Store:              d.Store,
			Conversations:      d.Conversations,
			CheckProjectAccess: d.CheckProjectIDAccess,
		})
	}
	if d.Approvals != nil {
		s.RegisterResolver([]string{"approvals"}, &ApprovalsResolver{Store: d.Store, Approvals: d.Approvals})
	}
	if d.Store != nil && d.ChunkIndex != nil {
		s.RegisterResolver(nil, &DocumentChunkFallbackResolver{Store: d.Store, ChunkIndex: d.ChunkIndex})
	}
}

// LegacyDeps bundles all optional fields passed on compose.SearchService in legacy/test wiring.
type LegacyDeps struct {
	CoreDeps
	AgentRooms *agentrooms.Service
	Projects   *projects.Service
	Meetings   *meetings.Service
	Workflows  *workflows.Service
	DevStudio  *devstudio.Service
	Collab     *collab.Service
}

// RegisterMissingIntoRegistries populates sr/rr with adapters for any non-nil services in d
// that are not already registered (preserving 100% backward compatibility with legacy wiring tests).
func RegisterMissingIntoRegistries(sr *extruntime.SearchRegistry, rr *extruntime.ResolverRegistry, d LegacyDeps) {
	if sr != nil {
		if d.KBSearch != nil && !sr.Has("documents") {
			_, _ = sr.Register("core-kb", &KBSearchProvider{KBSearch: d.KBSearch, VFS: d.KBVFS, Embedder: d.KBEmbedder}, extruntime.WithSearchKinds("documents"), extruntime.WithSearchPriority(90))
		}
		if d.Tables != nil && !sr.Has("tables") {
			_, _ = sr.Register("core-tables", &TablesSearchProvider{Tables: d.Tables}, extruntime.WithSearchKinds("tables"), extruntime.WithSearchPriority(85))
		}
		if d.Tables != nil && !sr.Has("records") {
			_, _ = sr.Register("core-tables", &TableRecordsSearchProvider{Tables: d.Tables, Auth: d.Auth}, extruntime.WithSearchKinds("records"), extruntime.WithSearchPriority(80))
		}
		if d.Projects != nil && !sr.Has("projects") {
			_, _ = sr.Register("mod-projects", &ProjectsSearchProvider{Auth: d.Auth, Projects: d.Projects}, extruntime.WithSearchKinds("projects"), extruntime.WithSearchPriority(78))
		}
		if d.Meetings != nil && !sr.Has("meetings") {
			_, _ = sr.Register("mod-meetings", &MeetingsSearchProvider{Meetings: d.Meetings}, extruntime.WithSearchKinds("meetings"), extruntime.WithSearchPriority(75))
		}
		if d.Conversations != nil && !sr.Has("conversations") {
			_, _ = sr.Register("core-conversations", &ConversationsSearchProvider{Conversations: d.Conversations}, extruntime.WithSearchKinds("conversations"), extruntime.WithSearchPriority(70))
		}
		if d.Approvals != nil && !sr.Has("approvals") {
			_, _ = sr.Register("core-approvals", &ApprovalsSearchProvider{Approvals: d.Approvals}, extruntime.WithSearchKinds("approvals"), extruntime.WithSearchPriority(65))
		}
		if d.Workflows != nil && !sr.Has("workflows") {
			_, _ = sr.Register("mod-workflows", &WorkflowsSearchProvider{Workflows: d.Workflows}, extruntime.WithSearchKinds("workflows"), extruntime.WithSearchPriority(60))
		}
		if d.DevStudio != nil && !sr.Has("devstudio") {
			_, _ = sr.Register("mod-dev-studio", &DevStudioSearchProvider{DevStudio: d.DevStudio}, extruntime.WithSearchKinds("apps", "skills", "mcp_servers"), extruntime.WithSearchPriority(55))
		}
		if d.Collab != nil && !sr.Has("comments") {
			var checkURI func(ctx context.Context, rawURI string, write bool) error
			if d.Projects != nil && d.Auth != nil {
				checkURI = func(ctx context.Context, rawURI string, write bool) error {
					return CheckCollabURIProjectAccess(ctx, d.Auth, d.Projects, rawURI, write)
				}
			}
			_, _ = sr.Register("mod-collab", &CollabCommentsSearchProvider{Collab: d.Collab, CheckURIProjectAccess: checkURI}, extruntime.WithSearchKinds("comments"), extruntime.WithSearchPriority(50))
		}
	}

	if rr != nil {
		if d.KBVFS != nil && !rr.HasProvider("vfs") {
			_, _ = rr.Register("core-kb", []string{"vfs", "kb"}, &VFSFileResolver{Store: d.Store, VFS: d.KBVFS})
			_, _ = rr.Register("core-kb", []string{"kb"}, &KBDocResolver{
				Store:            d.Store,
				Auth:             d.Auth,
				VFS:              d.KBVFS,
				PathACL:          d.KBPathACL,
				CollectionLookup: d.KBCollectionLookup,
				GapLookup:        d.KBGapLookup,
			})
		}
		if d.AgentRooms != nil && !rr.HasProvider("agentrooms") {
			_, _ = rr.Register("mod-agent-rooms", []string{"agentrooms", "ext:agentrooms"}, &AgentProfileResolver{
				Store:      d.Store,
				Auth:       d.Auth,
				AgentRooms: d.AgentRooms,
			})
		}
		if d.Tables != nil && !rr.HasProvider("tables") {
			_, _ = rr.Register("core-tables", []string{"tables"}, &TablesResolver{Store: d.Store, Auth: d.Auth, Tables: d.Tables})
		}
		if d.Projects != nil && !rr.HasProvider("projects") {
			_, _ = rr.Register("mod-projects", []string{"projects", "ext:projects"}, &ProjectsResolver{Store: d.Store, Auth: d.Auth, Projects: d.Projects})
		}
		if d.Meetings != nil && !rr.HasProvider("meetings") {
			_, _ = rr.Register("mod-meetings", []string{"meetings", "ext:meetings"}, &MeetingsResolver{Store: d.Store, Meetings: d.Meetings})
		}
		if d.Conversations != nil && !rr.HasProvider("conversations") {
			var checkProj func(ctx context.Context, projectID string) error
			if d.Projects != nil {
				checkProj = func(ctx context.Context, projectID string) error {
					return CheckProjectIDAccess(ctx, d.Auth, d.Projects, projectID, false)
				}
			}
			_, _ = rr.Register("core-conversations", []string{"conversations", "chat", "conv"}, &ConversationsResolver{
				Store:              d.Store,
				Conversations:      d.Conversations,
				CheckProjectAccess: checkProj,
			})
		}
		if d.Workflows != nil && !rr.HasProvider("workflows") {
			_, _ = rr.Register("mod-workflows", []string{"workflows", "ext:workflows"}, &WorkflowsResolver{Store: d.Store, Workflows: d.Workflows})
		}
		if d.Approvals != nil && !rr.HasProvider("approvals") {
			_, _ = rr.Register("core-approvals", []string{"approvals"}, &ApprovalsResolver{Store: d.Store, Approvals: d.Approvals})
		}
		if d.DevStudio != nil && !rr.HasProvider("devstudio") {
			_, _ = rr.Register("mod-dev-studio", []string{"devstudio", "apps"}, &DevStudioResolver{Store: d.Store, DevStudio: d.DevStudio})
		}
		if d.Store != nil && d.ChunkIndex != nil {
			_, _ = rr.Register("core-kb-fallback", nil, &DocumentChunkFallbackResolver{Store: d.Store, ChunkIndex: d.ChunkIndex})
		}
	}
}
