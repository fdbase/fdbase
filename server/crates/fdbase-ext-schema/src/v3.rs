//! Canonical `fdbase-extension.json` v3 manifest schema, lossless v2 -> v3 upcast,
//! dual-version parser, `HostApisSpec`, `ContributesSpec`, and v3 validation (ADR-0013).

use std::collections::{HashMap, HashSet};
use std::ops::{Deref, DerefMut};

use serde::{Deserialize, Serialize};

use crate::semver::SemVerRange;
use crate::types::{
    MANIFEST_SCHEMA_VERSION_V2, ManifestV2, PgIsolationMode, PluginGrade, PluginWidgetDecl,
    ToolDescriptor, UiSlot,
};
use crate::validate::{
    SchemaError, is_known_core_plugin, is_valid_manifest_id, normalize_core_plugin_id,
    validate_public_routes,
};
use crate::when::WhenEvaluator;

pub const MANIFEST_SCHEMA_VERSION_V3: &str = "fdbase.ext/v3";
pub const MAX_OPTIONAL_DEPENDS_ON: usize = 32;
pub const MAX_EXTENSION_PACK: usize = 64;
pub const MAX_ACTIVATION_EVENTS: usize = 64;

fn inv(m: impl Into<String>) -> SchemaError {
    SchemaError::InvalidManifest(m.into())
}
macro_rules! ensure {
    ($c:expr, $m:expr) => {
        if !($c) {
            return Err(inv($m));
        }
    };
}
macro_rules! dto_default { ($($n:ident { $($(#[$m:meta])* pub $f:ident : $t:ty),* $(,)? });* $(;)?) => { $(#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)] #[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))] #[serde(default)] pub struct $n { $($(#[$m])* pub $f: $t),* })* }; }
macro_rules! dto { ($($n:ident { $($(#[$m:meta])* pub $f:ident : $t:ty),* $(,)? });* $(;)?) => { $(#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)] #[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))] pub struct $n { $($(#[$m])* pub $f: $t),* })* }; }

dto_default!(
    EnginesSpec { pub fdbase: Option<String> };
    HostLlmSlotDecl { pub slot: String, #[serde(alias = "streamingAllowed")] pub streaming_allowed: bool, #[serde(alias = "thinkingDelta")] pub thinking_delta: bool };
    HostStorageSpec { pub isolation: PgIsolationMode, #[serde(alias = "readOnlySql")] pub read_only_sql: bool };
    HostLocksSpec { pub enabled: bool, #[serde(alias = "maxTtlSec")] pub max_ttl_sec: Option<u32> };
    HostPublicRoutesSpec { pub prefixes: Vec<String>, #[serde(alias = "rateLimitProfile")] pub rate_limit_profile: Option<String> };
    HostApisSpec { #[serde(alias = "llmSlots")] pub llm_slots: Vec<HostLlmSlotDecl>, pub storage: Option<HostStorageSpec>, pub locks: Option<HostLocksSpec>, #[serde(alias = "publicRoutes")] pub public_routes: Option<HostPublicRoutesSpec> };
    ContributesSpec {
        pub commands: Vec<CommandContribution>, pub menus: Vec<MenuContribution>, pub views: Vec<ViewContribution>,
        #[serde(alias = "workspaceNodes")] pub workspace_nodes: Vec<WorkspaceNodeContribution>,
        #[serde(alias = "editorEmbeds")] pub editor_embeds: Vec<EditorEmbedContribution>,
        #[serde(alias = "chatParticipants")] pub chat_participants: Vec<ChatParticipantContribution>,
        #[serde(alias = "lmTools")] pub lm_tools: Vec<ToolDescriptor>,
        #[serde(alias = "homeWidgets")] pub home_widgets: Vec<PluginWidgetDecl>,
        #[serde(alias = "standalonePages")] pub standalone_pages: Vec<StandalonePageContribution>,
        pub configuration: Option<serde_json::Value>,
        #[serde(alias = "publicRoutes")] pub public_routes: Vec<PublicRouteContribution>
    }
);
dto!(
    CommandContribution { pub id: String, pub title: HashMap<String, String>, #[serde(default)] pub icon: Option<String>, #[serde(default, alias = "requiredRole")] pub required_role: Option<String>, #[serde(default)] pub when: Option<String> };
    MenuContribution { pub mount: String, pub command: String, #[serde(default)] pub group: Option<String>, #[serde(default)] pub when: Option<String> };
    ViewContribution { pub id: String, pub slot: UiSlot, pub title: HashMap<String, String>, #[serde(default)] pub when: Option<String> };
    WorkspaceNodeContribution { pub kind: String, pub label: HashMap<String, String>, #[serde(default)] pub icon: Option<String>, #[serde(default)] pub when: Option<String> };
    ChatParticipantContribution { pub id: String, pub handle: String, #[serde(default)] pub description: Option<HashMap<String, String>>, #[serde(default, alias = "slashCommands")] pub slash_commands: Vec<String>, #[serde(default)] pub when: Option<String> };
    StandalonePageContribution { pub id: String, pub route: String, pub title: HashMap<String, String>, #[serde(default)] pub when: Option<String> };
    PublicRouteContribution { pub prefix: String, #[serde(default, alias = "rateLimitProfile")] pub rate_limit_profile: Option<String>, #[serde(default)] pub when: Option<String> };
    ManifestV3 {
        #[serde(flatten)] pub base: ManifestV2,
        #[serde(default, alias = "optionalDependsOn")] pub optional_depends_on: Vec<String>,
        #[serde(default, alias = "extensionPack")] pub extension_pack: Vec<String>,
        #[serde(default)] pub engines: EnginesSpec,
        #[serde(default, alias = "activationEvents")] pub activation_events: Vec<String>,
        #[serde(default, alias = "hostApis")] pub host_apis: HostApisSpec,
        #[serde(default)] pub contributes: ContributesSpec
    }
);
pub type EditorEmbedContribution = WorkspaceNodeContribution;

impl Deref for ManifestV3 {
    type Target = ManifestV2;
    fn deref(&self) -> &Self::Target {
        &self.base
    }
}
impl DerefMut for ManifestV3 {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.base
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestAny {
    V2(Box<ManifestV2>),
    V3(Box<ManifestV3>),
}

impl ManifestAny {
    pub fn parse_str(raw: &str) -> Result<Self, SchemaError> {
        Self::from_value(serde_json::from_str(raw).map_err(|e| inv(e.to_string()))?)
    }
    pub fn from_value(v: serde_json::Value) -> Result<Self, SchemaError> {
        let ver = v
            .get("schema_version")
            .or_else(|| v.get("schemaVersion"))
            .and_then(|x| x.as_str());
        match ver {
            Some(MANIFEST_SCHEMA_VERSION_V2) => Ok(Self::V2(Box::new(
                serde_json::from_value(v).map_err(|e| inv(e.to_string()))?,
            ))),
            Some(MANIFEST_SCHEMA_VERSION_V3) => Ok(Self::V3(Box::new(
                serde_json::from_value(v).map_err(|e| inv(e.to_string()))?,
            ))),
            _ => Err(inv("unsupported manifest schema_version")),
        }
    }
    pub fn validate(&self) -> Result<(), SchemaError> {
        match self {
            Self::V2(m) => m.validate(),
            Self::V3(m) => m.validate(),
        }
    }
    #[must_use]
    pub fn into_v3(self) -> ManifestV3 {
        match self {
            Self::V2(m) => (*m).into_v3(),
            Self::V3(m) => *m,
        }
    }
}

impl ManifestV2 {
    #[must_use]
    pub fn into_v3(mut self) -> ManifestV3 {
        let pr = self
            .public_routes
            .iter()
            .map(|p| PublicRouteContribution {
                prefix: p.clone(),
                rate_limit_profile: None,
                when: None,
            })
            .collect();
        let contributes = ContributesSpec {
            lm_tools: self.tools.clone(),
            home_widgets: self.widgets.clone(),
            public_routes: pr,
            ..Default::default()
        };
        self.schema_version = MANIFEST_SCHEMA_VERSION_V3.into();
        ManifestV3 {
            base: self,
            optional_depends_on: Vec::new(),
            extension_pack: Vec::new(),
            engines: EnginesSpec::default(),
            activation_events: Vec::new(),
            host_apis: HostApisSpec::default(),
            contributes,
        }
    }
}

impl ManifestV3 {
    pub fn parse_lossless(raw: &str) -> Result<Self, SchemaError> {
        let p = ManifestAny::parse_str(raw)?;
        p.validate()?;
        Ok(p.into_v3())
    }
    pub fn from_json_value_lossless(v: serde_json::Value) -> Result<Self, SchemaError> {
        let p = ManifestAny::from_value(v)?;
        p.validate()?;
        Ok(p.into_v3())
    }
    pub fn validate(&self) -> Result<(), SchemaError> {
        ensure!(
            self.base.schema_version == MANIFEST_SCHEMA_VERSION_V3,
            "expected fdbase.ext/v3"
        );
        self.base.validate_body()?;
        validate_refs(
            "optional_depends_on",
            &self.id,
            &self.optional_depends_on,
            MAX_OPTIONAL_DEPENDS_ON,
        )?;
        let req: HashSet<&str> = self
            .depends_on
            .iter()
            .map(|s| normalize_core_plugin_id(s))
            .collect();
        ensure!(
            !self
                .optional_depends_on
                .iter()
                .any(|o| req.contains(normalize_core_plugin_id(o))),
            "dep overlap"
        );
        validate_refs(
            "extension_pack",
            &self.id,
            &self.extension_pack,
            MAX_EXTENSION_PACK,
        )?;
        if let Some(r) = &self.engines.fdbase {
            SemVerRange::parse(r)?;
        }
        validate_events(self.effective_grade(), &self.activation_events)?;
        if let Some(pr) = &self.host_apis.public_routes {
            validate_public_routes(&pr.prefixes)?;
        }
        validate_contributes(&self.contributes)
    }
}

fn validate_refs(
    field: &str,
    self_id: &str,
    ids: &[String],
    max: usize,
) -> Result<(), SchemaError> {
    ensure!(ids.len() <= max, field);
    let (mut seen, me) = (
        HashSet::with_capacity(ids.len()),
        normalize_core_plugin_id(self_id),
    );
    for id in ids {
        let ok = is_valid_manifest_id(id)
            && !id.starts_with('.')
            && !id.ends_with('.')
            && !id.contains("..")
            && id.contains('.');
        ensure!(
            ok && id != self_id && normalize_core_plugin_id(id) != me,
            field
        );
        ensure!(!id.starts_with("core.") || is_known_core_plugin(id), field);
        ensure!(seen.insert(id.as_str()), field);
    }
    Ok(())
}

fn validate_events(grade: PluginGrade, events: &[String]) -> Result<(), SchemaError> {
    ensure!(
        events.len() <= MAX_ACTIVATION_EVENTS,
        "too many activation_events"
    );
    let pfx = [
        "onCommand:",
        "onView:",
        "onNodeKind:",
        "onChatParticipant:",
        "onPublicRoute:",
        "onEvent:",
    ];
    for ev in events {
        let t = ev.trim();
        ensure!(!t.is_empty(), "blank activation event");
        if t == "*" {
            ensure!(grade == PluginGrade::G3, "'*' forbidden for non-G3");
            continue;
        }
        let ok = t == "onStartupFinished"
            || pfx
                .iter()
                .any(|p| t.strip_prefix(p).is_some_and(|r| !r.trim().is_empty()));
        ensure!(ok, "invalid activation event");
    }
    Ok(())
}

fn validate_contributes(c: &ContributesSpec) -> Result<(), SchemaError> {
    ensure!(
        !c.commands.iter().any(|x| x.id.trim().is_empty()),
        "empty command id"
    );
    let prefixes: Vec<String> = c.public_routes.iter().map(|r| r.prefix.clone()).collect();
    validate_public_routes(&prefixes)?;
    ensure!(
        !c.configuration.as_ref().is_some_and(|v| !v.is_object()),
        "configuration must be object"
    );
    macro_rules! chk { ($($list:expr),*) => { $(for x in $list { if let Some(w) = x.when.as_deref() { WhenEvaluator::parse(w).map_err(|e| inv(e.to_string()))?; } })* }; }
    chk!(
        &c.commands,
        &c.menus,
        &c.views,
        &c.workspace_nodes,
        &c.editor_embeds,
        &c.chat_participants,
        &c.standalone_pages,
        &c.public_routes
    );
    Ok(())
}
