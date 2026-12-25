-- Phase 0 Ontology 100x Optimization: PG17 INCLUDE covering indexes on ontology_links.
-- Enables Index-Only Scans for forward and reverse LinkType traversals without heap fetches.

CREATE INDEX IF NOT EXISTS idx_ontology_links_from_covering
    ON ontology_links (space_id, namespace, link_type, from_object_id)
    INCLUDE (to_object_id, to_object_type);

CREATE INDEX IF NOT EXISTS idx_ontology_links_to_covering
    ON ontology_links (space_id, namespace, link_type, to_object_id)
    INCLUDE (from_object_id, from_object_type);
