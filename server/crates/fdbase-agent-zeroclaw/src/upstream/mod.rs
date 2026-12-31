//! Vendored and surgically trimmed pure-Rust ZeroClaw core engine modules.
//!
//! Derived from `zeroclaw-labs/zeroclaw` (MIT OR Apache-2.0, commit `5e85e58`)
//! with all SQLite, provider SDK, IM channel, hardware, tunnel, relay, and
//! heavy observability dependencies removed per ADR-0007.

pub mod budget;
pub mod history;
pub mod loop_detector;
pub mod repetition;
pub mod sop_graph;
pub mod thinking;
pub mod tool_call_parser;
pub mod turn_stop;
