package runtime

import (
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

// CapOntologyInterfaceQuerier is the industry-neutral Cordis capability token exposing
// polymorphic Ontology Interface queries across sibling Layer 3 bricks with zero cross-module imports.
var CapOntologyInterfaceQuerier = NewToken[contracts.OntologyInterfaceQuerier]("mod.bridge.ontology_interface_querier", "v2")
