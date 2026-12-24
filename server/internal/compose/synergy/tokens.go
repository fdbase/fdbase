package synergy

import (
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
)

// Typed Cordis capability tokens for Layer 2 synergy SPI bridges and the host-scoped Router.
// Layer 3 modules (ext-conversations, ext-vfs, mod-agent-rooms, fitoutmat) provide or consume
// these tokens via Cordis Scope with zero cross-module Go imports and zero cross-table SQL.
var (
	CapRouter = extruntime.NewToken[*Router]("fdb.synergy.router", contracts.SynergyTokenVersion)

	CapThreadContextReader     = extruntime.NewToken[contracts.ThreadContextReader](contracts.TokenIDThreadContextReader, contracts.SynergyTokenVersion)
	CapChannelCardPoster       = extruntime.NewToken[contracts.ChannelCardPoster](contracts.TokenIDChannelCardPoster, contracts.SynergyTokenVersion)
	CapKBDocumentGateway       = extruntime.NewToken[contracts.KBDocumentGateway](contracts.TokenIDKBDocumentGateway, contracts.SynergyTokenVersion)
	CapAgentProfileProvisioner = extruntime.NewToken[contracts.AgentProfileProvisioner](contracts.TokenIDAgentProfileProvisioner, contracts.SynergyTokenVersion)
	CapKBPathACLChecker        = extruntime.NewToken[contracts.KBPathACLChecker](contracts.TokenIDKBPathACLChecker, contracts.SynergyTokenVersion)
	CapKBCollectionLookup      = extruntime.NewToken[contracts.KBCollectionLookup](contracts.TokenIDKBCollectionLookup, contracts.SynergyTokenVersion)
	CapKBGapLookup             = extruntime.NewToken[contracts.KBGapLookup](contracts.TokenIDKBGapLookup, contracts.SynergyTokenVersion)
)
