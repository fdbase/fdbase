//! Ontology (`core.ontology`) HTTP routes: Object Types, Link Types, Action Types,
//! OSP/PSP-enforced Object/Link instances, and HITL-gated kinetic action execution.

mod instances;
mod schema;

pub use instances::*;
pub use schema::*;
