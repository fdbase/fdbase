package runtime

import "github.com/fdbase/fdbase/server/internal/ext/contracts"

// Typed Cordis L2 capability tokens for ADR-0006 P2/P4 workspace & optional-module decoupling.
// Optional Layer 3 plugins provide these tokens inside their own Scopes; consumers discover or
// reactively inject them at runtime with zero compile-time module coupling.
var (
	CapContextPackContributor = NewToken[contracts.ContextPackContributor](contracts.TokenIDContextPackContributor, "v2")
	CapSkillCatalogReader     = NewToken[contracts.SkillCatalogReader](contracts.TokenIDSkillCatalogReader, "v2")
	CapCloudAssetFetcher      = NewToken[contracts.CloudAssetFetcher](contracts.TokenIDCloudAssetFetcher, "v2")
	CapSpaceAccessResolver    = NewToken[contracts.SpaceAccessResolver](contracts.TokenIDSpaceAccessResolver, "v2")
	CapIMChannelCardPoster    = NewToken[contracts.IMChannelCardPoster](contracts.TokenIDIMChannelCardPoster, "v2")
	CapAgentProfileReader     = NewToken[contracts.AgentProfileReader](contracts.TokenIDAgentProfileReader, "v2")
	CapAgentRoomRunnerBridge  = NewToken[contracts.AgentRoomRunnerBridge](contracts.TokenIDAgentRoomRunnerBridge, "v2")
)
