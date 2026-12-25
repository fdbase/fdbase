package ontology

import "github.com/fdbase/fdbase/server/pkg/extsdk"

// SeedCompiledSchemaForTest populates the in-memory CompiledOntology LRU cache for pure-CPU benchmarks.
func (s *Service) SeedCompiledSchemaForTest(spaceID, namespace string, schema *extsdk.OntologySchema) {
	if s == nil || s.schemaCache == nil || schema == nil {
		return
	}
	co := CompileOntologySchema(schema)
	co.SpaceID = spaceID
	co.Namespace = namespace
	s.schemaCache.Put(spaceID, namespace, co)
}
