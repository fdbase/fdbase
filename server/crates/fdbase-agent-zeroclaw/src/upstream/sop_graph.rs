//! Shared serde projection types, deterministic layout, validation, and
//! pure in-memory execution runner for the ZeroClaw SOP Blueprint graph.
//!
//! Adapted from ZeroClaw (`zeroclaw-sop-graph/src/lib.rs`, MIT OR Apache-2.0)
//! with pure-Rust validation and step-routing support (zero proc-macro deps).

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::{Deserialize, Serialize};

/// Node-id offset for synthetic trigger nodes, keeping them disjoint from
/// real step numbers. Trigger `i` gets node id `TRIGGER_NODE_BASE + i`.
pub const TRIGGER_NODE_BASE: u32 = 1_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PinClass {
    /// Execution-order edge: which step runs after which.
    Flow,
    /// Typed data edge derived from a `{{steps.N}}` binding.
    Data,
}

impl PinClass {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Flow => "flow",
            Self::Data => "data",
        }
    }

    #[must_use]
    pub const fn describe(&self) -> &'static str {
        match self {
            Self::Flow => "Execution-order edge: which step runs after which.",
            Self::Data => "Typed data edge derived from a {{steps.N}} binding.",
        }
    }

    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Flow => "flow",
            Self::Data => "data",
        }
    }
}

/// Why a flow wire exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlowRole {
    /// Implicit fallthrough or explicit `routing.next`.
    Sequence,
    /// `routing.depends_on` fan-in: source must complete before target runs.
    Dependency,
    /// `on_failure: goto` recovery edge.
    Failure,
    /// Named conditional port from `routing.switch`.
    Switch,
    /// Derived from the SOP's triggers; read-only, never hand-wired.
    Trigger,
}

impl FlowRole {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Sequence => "sequence",
            Self::Dependency => "dependency",
            Self::Failure => "failure",
            Self::Switch => "switch",
            Self::Trigger => "trigger",
        }
    }

    #[must_use]
    pub const fn describe(&self) -> &'static str {
        match self {
            Self::Sequence => "Implicit fallthrough or explicit routing.next.",
            Self::Dependency => {
                "routing.depends_on fan-in: source must complete before target runs."
            }
            Self::Failure => "on_failure: goto recovery edge.",
            Self::Switch => "Named conditional port from routing.switch.",
            Self::Trigger => "Derived from the SOP's triggers; read-only, never hand-wired.",
        }
    }

    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Sequence => "next step",
            Self::Dependency => "waits for",
            Self::Failure => "on failure",
            Self::Switch => "branch",
            Self::Trigger => "trigger",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    /// An executable SOP step.
    #[default]
    Step,
    /// A synthetic entry node representing one of the SOP's triggers.
    Trigger,
}

/// One connection point on a node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphPin {
    pub class: PinClass,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_type: Option<String>,
    pub required: bool,
}

/// A node in the projected graph: one SOP step, or one synthetic trigger entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphNode {
    pub step: u32,
    pub title: String,
    #[serde(default)]
    pub kind: NodeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_index: Option<u32>,
    #[serde(default)]
    pub inputs: Vec<GraphPin>,
    #[serde(default)]
    pub outputs: Vec<GraphPin>,
}

/// A directed edge between two nodes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphWire {
    pub class: PinClass,
    pub from_step: u32,
    pub to_step: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_role: Option<FlowRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_pin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_pin: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphSeverity {
    Warning,
    Error,
}

/// A validation finding anchored to a step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphDiagnostic {
    pub severity: GraphSeverity,
    pub step: u32,
    pub message: String,
}

/// Grid placement for one node.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct NodePosition {
    pub step: u32,
    pub col: u32,
    pub row: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
}

pub const LAYOUT_NODE_W: f64 = 210.0;
pub const LAYOUT_NODE_H: f64 = 84.0;
pub const LAYOUT_COL_GAP: f64 = 130.0;
pub const LAYOUT_ROW_GAP: f64 = 46.0;
pub const LAYOUT_ORIGIN: f64 = 24.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct LayoutGeometry {
    pub node_w: f64,
    pub node_h: f64,
    pub col_gap: f64,
    pub row_gap: f64,
    pub origin: f64,
}

impl LayoutGeometry {
    pub const CANONICAL: Self = Self {
        node_w: LAYOUT_NODE_W,
        node_h: LAYOUT_NODE_H,
        col_gap: LAYOUT_COL_GAP,
        row_gap: LAYOUT_ROW_GAP,
        origin: LAYOUT_ORIGIN,
    };

    #[must_use]
    pub const fn col_pitch(&self) -> f64 {
        self.node_w + self.col_gap
    }

    #[must_use]
    pub const fn row_pitch(&self) -> f64 {
        self.node_h + self.row_gap
    }
}

impl Default for LayoutGeometry {
    fn default() -> Self {
        Self::CANONICAL
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GraphLayout {
    #[serde(default)]
    pub positions: Vec<NodePosition>,
    #[serde(default)]
    pub columns: u32,
    #[serde(default)]
    pub rows: u32,
    #[serde(default)]
    pub geometry: LayoutGeometry,
}

impl Default for GraphLayout {
    fn default() -> Self {
        Self {
            positions: Vec::new(),
            columns: 0,
            rows: 0,
            geometry: LayoutGeometry::CANONICAL,
        }
    }
}

/// The full projected SOP graph.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct SopGraph {
    #[serde(default)]
    pub nodes: Vec<GraphNode>,
    #[serde(default)]
    pub wires: Vec<GraphWire>,
    #[serde(default)]
    pub diagnostics: Vec<GraphDiagnostic>,
    #[serde(default)]
    pub layout: GraphLayout,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeRunState {
    #[default]
    Pending,
    Active,
    Completed,
    Failed,
    Skipped,
}

impl NodeRunState {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Active => "active",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }

    #[must_use]
    pub const fn describe(&self) -> &'static str {
        match self {
            Self::Pending => "Not reached yet (or the run ended before reaching it).",
            Self::Active => "The run's current step while the run is live.",
            Self::Completed => "The step finished successfully.",
            Self::Failed => "The step errored and did not complete.",
            Self::Skipped => "The step was routed around and never ran.",
        }
    }

    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Active => "running",
            Self::Completed => "done",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegendEntry {
    pub key: String,
    pub label: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphLegend {
    pub flow_roles: Vec<LegendEntry>,
    pub pin_classes: Vec<LegendEntry>,
    pub run_states: Vec<LegendEntry>,
}

impl GraphLegend {
    #[must_use]
    pub fn canonical() -> Self {
        let flow_roles = [
            FlowRole::Sequence,
            FlowRole::Dependency,
            FlowRole::Failure,
            FlowRole::Switch,
            FlowRole::Trigger,
        ]
        .into_iter()
        .map(|role| LegendEntry {
            key: role.as_str().to_string(),
            label: role.label().to_string(),
            description: role.describe().to_string(),
        })
        .collect();
        let pin_classes = [PinClass::Flow, PinClass::Data]
            .into_iter()
            .map(|class| LegendEntry {
                key: class.as_str().to_string(),
                label: class.label().to_string(),
                description: class.describe().to_string(),
            })
            .collect();
        let run_states = [
            NodeRunState::Pending,
            NodeRunState::Active,
            NodeRunState::Completed,
            NodeRunState::Failed,
            NodeRunState::Skipped,
        ]
        .into_iter()
        .map(|state| LegendEntry {
            key: state.as_str().to_string(),
            label: state.label().to_string(),
            description: state.describe().to_string(),
        })
        .collect();
        Self {
            flow_roles,
            pin_classes,
            run_states,
        }
    }
}

/// Pure-Rust validation pass over a [`SopGraph`].
///
/// Checks for duplicate step IDs, dangling wire endpoints, pre-existing
/// error diagnostics, and cycles across non-failure flow wires.
#[must_use]
pub fn validate_sop_graph(graph: &SopGraph) -> Vec<GraphDiagnostic> {
    let mut diagnostics: Vec<GraphDiagnostic> = graph
        .diagnostics
        .iter()
        .filter(|d| d.severity == GraphSeverity::Error)
        .cloned()
        .collect();

    let mut step_ids = BTreeSet::new();
    for node in &graph.nodes {
        if !step_ids.insert(node.step) {
            diagnostics.push(GraphDiagnostic {
                severity: GraphSeverity::Error,
                step: node.step,
                message: format!("duplicate SOP node step id {}", node.step),
            });
        }
    }

    for wire in &graph.wires {
        if !step_ids.contains(&wire.from_step) {
            diagnostics.push(GraphDiagnostic {
                severity: GraphSeverity::Error,
                step: wire.from_step,
                message: format!(
                    "wire references missing source step {} -> {}",
                    wire.from_step, wire.to_step
                ),
            });
        }
        if !step_ids.contains(&wire.to_step) {
            diagnostics.push(GraphDiagnostic {
                severity: GraphSeverity::Error,
                step: wire.to_step,
                message: format!(
                    "wire references missing target step {} -> {}",
                    wire.from_step, wire.to_step
                ),
            });
        }
    }

    if !diagnostics.is_empty() {
        return diagnostics;
    }

    // Cycle check across normal flow wires (Sequence / Dependency / Trigger / Switch).
    let mut in_degree: BTreeMap<u32, usize> = step_ids.iter().map(|&id| (id, 0)).collect();
    let mut adj: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for wire in &graph.wires {
        if wire.class == PinClass::Flow && wire.flow_role != Some(FlowRole::Failure) {
            adj.entry(wire.from_step).or_default().push(wire.to_step);
            if let Some(deg) = in_degree.get_mut(&wire.to_step) {
                *deg = deg.saturating_add(1);
            }
        }
    }

    let mut queue: VecDeque<u32> = in_degree
        .iter()
        .filter_map(|(&id, &deg)| (deg == 0).then_some(id))
        .collect();
    let mut visited = 0usize;
    while let Some(curr) = queue.pop_front() {
        visited += 1;
        if let Some(neighbors) = adj.get(&curr) {
            for &next in neighbors {
                if let Some(deg) = in_degree.get_mut(&next) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        queue.push_back(next);
                    }
                }
            }
        }
    }

    if visited < step_ids.len() {
        for (&step, &deg) in &in_degree {
            if deg > 0 {
                diagnostics.push(GraphDiagnostic {
                    severity: GraphSeverity::Error,
                    step,
                    message: format!("SOP flow cycle involves step {step}"),
                });
            }
        }
    }

    diagnostics
}

/// Pure in-memory SOP step execution state machine.
///
/// Resolves step ordering from flow wires (falling back to ascending step IDs
/// when no explicit flow wires exist), supports failure recovery edges
/// (`FlowRole::Failure`), and tracks per-node [`NodeRunState`].
#[derive(Debug, Clone)]
pub struct SopGraphRunner {
    nodes: BTreeMap<u32, GraphNode>,
    wires: Vec<GraphWire>,
    states: BTreeMap<u32, NodeRunState>,
    outputs: BTreeMap<u32, String>,
    ordered_steps: Vec<u32>,
    cursor: usize,
    forced_next: Option<u32>,
}

impl SopGraphRunner {
    /// Builds a runner for a validated [`SopGraph`].
    ///
    /// Returns `Err(diagnostics)` if validation fails with any `Error` diagnostic.
    pub fn try_new(graph: &SopGraph) -> Result<Self, Vec<GraphDiagnostic>> {
        let diagnostics = validate_sop_graph(graph);
        if !diagnostics.is_empty() {
            return Err(diagnostics);
        }

        let mut nodes = BTreeMap::new();
        let mut states = BTreeMap::new();
        for node in &graph.nodes {
            nodes.insert(node.step, node.clone());
            let initial = if node.kind == NodeKind::Trigger {
                NodeRunState::Completed
            } else {
                NodeRunState::Pending
            };
            states.insert(node.step, initial);
        }

        let ordered_steps = compute_topological_step_order(graph);

        Ok(Self {
            nodes,
            wires: graph.wires.clone(),
            states,
            outputs: BTreeMap::new(),
            ordered_steps,
            cursor: 0,
            forced_next: None,
        })
    }

    /// Total executable step nodes (excluding synthetic trigger nodes).
    #[must_use]
    pub fn total_steps(&self) -> usize {
        self.ordered_steps.len()
    }

    /// Returns the current state snapshot of all nodes.
    #[must_use]
    pub fn states(&self) -> &BTreeMap<u32, NodeRunState> {
        &self.states
    }

    /// Returns the recorded output of a completed step, if any.
    #[must_use]
    pub fn step_output(&self, step: u32) -> Option<&str> {
        self.outputs.get(&step).map(String::as_str)
    }

    /// Advances to and marks the next runnable step as [`NodeRunState::Active`].
    pub fn next_step(&mut self) -> Option<GraphNode> {
        if let Some(target) = self.forced_next.take() {
            if let Some(node) = self.nodes.get(&target).cloned() {
                self.states.insert(target, NodeRunState::Active);
                return Some(node);
            }
        }

        while self.cursor < self.ordered_steps.len() {
            let step = self.ordered_steps[self.cursor];
            self.cursor += 1;
            if self.states.get(&step).copied() == Some(NodeRunState::Pending) {
                self.states.insert(step, NodeRunState::Active);
                return self.nodes.get(&step).cloned();
            }
        }

        None
    }

    /// Marks `step` as completed with its output summary.
    pub fn mark_completed(&mut self, step: u32, output: String) {
        self.states.insert(step, NodeRunState::Completed);
        self.outputs.insert(step, output);
    }

    /// Marks `step` as failed and checks for a `FlowRole::Failure` recovery edge.
    ///
    /// Returns `Some(recovery_step)` if a failure-recovery edge was scheduled.
    pub fn mark_failed(&mut self, step: u32, reason: String) -> Option<u32> {
        self.states.insert(step, NodeRunState::Failed);
        self.outputs.insert(step, reason);

        let recovery = self
            .wires
            .iter()
            .find(|w| {
                w.class == PinClass::Flow
                    && w.flow_role == Some(FlowRole::Failure)
                    && w.from_step == step
            })
            .map(|w| w.to_step);

        if let Some(target) = recovery {
            self.forced_next = Some(target);
        }
        recovery
    }

    /// Formats a step execution instruction prompt for the agent loop.
    #[must_use]
    pub fn format_step_prompt(&self, node: &GraphNode, step_index: usize) -> String {
        let mut prompt = format!(
            "[SOP: {} — Step {} of {}]\nExecute step {}: {}",
            node.title,
            step_index,
            self.total_steps().max(1),
            node.step,
            node.title
        );
        if let Some(sub) = node.subtitle.as_deref().filter(|s| !s.trim().is_empty()) {
            prompt.push_str("\nDetails: ");
            prompt.push_str(sub.trim());
        }
        // Include outputs from upstream dependencies / data wires if present.
        let mut prior_refs = Vec::new();
        for wire in &self.wires {
            if wire.to_step == node.step
                && let Some(prev) = self.outputs.get(&wire.from_step)
            {
                prior_refs.push(format!("- Step {} output: {}", wire.from_step, prev));
            }
        }
        if !prior_refs.is_empty() {
            prompt.push_str("\nUpstream outputs:\n");
            prompt.push_str(&prior_refs.join("\n"));
        }
        prompt.push_str("\nWhen done, report your result.");
        prompt
    }
}

fn compute_topological_step_order(graph: &SopGraph) -> Vec<u32> {
    let step_nodes: BTreeSet<u32> = graph
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Step)
        .map(|n| n.step)
        .collect();

    let mut in_degree: BTreeMap<u32, usize> = step_nodes.iter().map(|&id| (id, 0)).collect();
    let mut adj: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for wire in &graph.wires {
        if wire.class == PinClass::Flow
            && wire.flow_role != Some(FlowRole::Failure)
            && step_nodes.contains(&wire.from_step)
            && step_nodes.contains(&wire.to_step)
        {
            adj.entry(wire.from_step).or_default().push(wire.to_step);
            if let Some(deg) = in_degree.get_mut(&wire.to_step) {
                *deg = deg.saturating_add(1);
            }
        }
    }

    // Use a BTreeSet as a deterministic min-heap by step number.
    let mut ready: BTreeSet<u32> = in_degree
        .iter()
        .filter_map(|(&id, &deg)| (deg == 0).then_some(id))
        .collect();

    let mut order = Vec::with_capacity(step_nodes.len());
    while let Some(curr) = ready.pop_first() {
        order.push(curr);
        if let Some(neighbors) = adj.get(&curr) {
            for &next in neighbors {
                if let Some(deg) = in_degree.get_mut(&next) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        ready.insert(next);
                    }
                }
            }
        }
    }

    order
}
