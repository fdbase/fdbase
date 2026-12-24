package runtime

import "github.com/realchendahuang/fdbase/server/pkg/extsdk"

// Enterprise Data Connectors L2 capability tokens for zero-import cross-brick composition
// (provided by internal/modules/connectors and consumed by internal/modules/ontology).
var (
	CapConnectorProjectionReader  = NewToken[extsdk.ProjectionReader]("mod.connectors.projection_reader", "v2")
	CapConnectorWritebackEnqueuer = NewToken[extsdk.WritebackEnqueuer]("mod.connectors.writeback_enqueuer", "v2")
)
