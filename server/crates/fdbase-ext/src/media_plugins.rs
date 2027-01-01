//! ADR-0005 W30 flagship full-media knowledge sub-plugin reference manifests and
//! deterministic graceful degradation resolver.
//!
//! Declares canonical `ManifestV2` descriptors plus `workspace_node` / `editor_embed`
//! slot metadata for the four flagship media knowledge sub-plugins:
//! - `ext.photos` (Photo Masonry / Waterfall)
//! - `ext.videos` (Video Player + Subtitle Timeline)
//! - `ext.audio` (Audio Waveform + Meeting Merger)
//! - `ext.whiteboard` (Spatial Canvas)
//!
//! When a sub-plugin is disabled in a space, [`resolve_media_node_presentation`]
//! deterministically degrades the node/embed to `core.workspace`'s standard `file` original
//! card (`fallback_plugin: "core.workspace"`, `degraded: true`) while preserving
//! `original_file_uri` with zero data loss.

use std::collections::HashMap;

use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::manifest::{
    MANIFEST_SCHEMA_VERSION_V2, ManifestV2, NetworkPolicy, PermissionsSpec, PluginCapabilitySlot,
    PluginDriver, PluginGrade, ResourceQuotaSpec, RuntimeSpec, RuntimeTier, TransportType, UiSlot,
};

/// Canonical plugin ID for the Photo Masonry media sub-plugin.
pub const MEDIA_PLUGIN_PHOTOS: &str = "ext.photos";
/// Canonical plugin ID for the Video + Subtitle Timeline media sub-plugin.
pub const MEDIA_PLUGIN_VIDEOS: &str = "ext.videos";
/// Canonical plugin ID for the Audio Waveform + Meeting Merger media sub-plugin.
pub const MEDIA_PLUGIN_AUDIO: &str = "ext.audio";
/// Canonical plugin ID for the Spatial Canvas Whiteboard media sub-plugin.
pub const MEDIA_PLUGIN_WHITEBOARD: &str = "ext.whiteboard";

/// Canonical fallback carrier plugin when a media sub-plugin is disabled (ADR-0005 §4).
pub const MEDIA_FALLBACK_PLUGIN: &str = CORE_PLUGIN_WORKSPACE;
/// Canonical degraded workspace node kind (`core.workspace` original file).
pub const MEDIA_FALLBACK_NODE_KIND: &str = "file";
/// Canonical degraded `fdb-embed` mode (`core.workspace` original file card).
pub const MEDIA_FALLBACK_EMBED_MODE: &str = "file_card";
/// Monochrome ToneIcon fallback name for degraded file nodes.
pub const MEDIA_FALLBACK_ICON: &str = "paperclip";

/// The four flagship ADR-0005 Phase 3 / W30 full-media knowledge sub-plugins.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MediaPluginKind {
    Photos,
    Videos,
    Audio,
    Whiteboard,
}

impl MediaPluginKind {
    /// Returns all four flagship media sub-plugin kinds in canonical order.
    #[must_use]
    pub const fn all() -> [Self; 4] {
        [Self::Photos, Self::Videos, Self::Audio, Self::Whiteboard]
    }

    /// Returns the canonical dot-namespaced plugin ID (`ext.*`).
    #[must_use]
    pub const fn plugin_id(self) -> &'static str {
        match self {
            Self::Photos => MEDIA_PLUGIN_PHOTOS,
            Self::Videos => MEDIA_PLUGIN_VIDEOS,
            Self::Audio => MEDIA_PLUGIN_AUDIO,
            Self::Whiteboard => MEDIA_PLUGIN_WHITEBOARD,
        }
    }

    /// Parses a canonical `ext.*` plugin ID into a [`MediaPluginKind`].
    #[must_use]
    pub fn from_plugin_id(plugin_id: &str) -> Option<Self> {
        match plugin_id {
            MEDIA_PLUGIN_PHOTOS => Some(Self::Photos),
            MEDIA_PLUGIN_VIDEOS => Some(Self::Videos),
            MEDIA_PLUGIN_AUDIO => Some(Self::Audio),
            MEDIA_PLUGIN_WHITEBOARD => Some(Self::Whiteboard),
            _ => None,
        }
    }
}

/// Declarative registration metadata for the ADR-0005 `workspace_node` UI slot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceNodeSlotDecl {
    pub kind: String,
    pub title_zh_cn: String,
    pub title_en: String,
    pub icon: String,
    pub uri_prefix: String,
    pub mime_types: Vec<String>,
    pub fallback_kind: String,
    pub create_command: String,
    pub embed_slash_command: String,
}

/// Declarative registration metadata for the ADR-0005 `editor_embed` UI slot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EditorEmbedSlotDecl {
    pub embed_kind: String,
    pub slash_command: String,
    pub renderer: String,
    pub supported_modes: Vec<String>,
    pub supports_timestamp_anchor: bool,
    pub fallback_mode: String,
}

/// Complete reference descriptor for a flagship media knowledge sub-plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MediaPluginDescriptor {
    pub kind: MediaPluginKind,
    pub manifest: ManifestV2,
    pub workspace_node: WorkspaceNodeSlotDecl,
    pub editor_embed: EditorEmbedSlotDecl,
}

/// Presentation state returned by [`resolve_media_node_presentation`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MediaPresentationStatus {
    Active,
    DegradedToKbFile,
}

/// Reason a media node or embed degraded to a standard `core.workspace` file card.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MediaDegradationReason {
    PluginDisabled,
    UnknownMediaPlugin,
}

/// Resolved presentation contract for rendering a media workspace node or `fdb-embed` block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MediaNodePresentation {
    pub status: MediaPresentationStatus,
    pub requested_plugin: String,
    pub active_plugin: String,
    pub fallback_plugin: String,
    pub degraded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degradation_reason: Option<MediaDegradationReason>,
    pub original_file_uri: String,
    pub node_kind: String,
    pub icon: String,
    pub embed_mode: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ui_slots: Vec<UiSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_node_slot: Option<WorkspaceNodeSlotDecl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_embed_slot: Option<EditorEmbedSlotDecl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reenable_hint: Option<String>,
}

fn localized(zh_cn: &str, en: &str) -> HashMap<String, String> {
    let mut map = HashMap::with_capacity(2);
    map.insert("zh-CN".to_string(), zh_cn.to_string());
    map.insert("en".to_string(), en.to_string());
    map
}

fn build_media_manifest(
    id: &str,
    slug: &str,
    name_zh: &str,
    name_en: &str,
    desc_zh: &str,
    desc_en: &str,
    read_scopes: &[&str],
) -> ManifestV2 {
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: id.to_string(),
        slug: slug.to_string(),
        version: "1.0.0".to_string(),
        name: localized(name_zh, name_en),
        description: Some(localized(desc_zh, desc_en)),
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::UnixSocket,
            endpoint: None,
            healthcheck: Some("/healthz".to_string()),
            rpc_timeout_sec: Some(30),
        },
        permissions: PermissionsSpec {
            required_role: Some("viewer".to_string()),
            scopes: vec!["workspace.read".to_string(), "kb.file.read".to_string()],
            egress_domains: Vec::new(),
            read: read_scopes.iter().map(|s| (*s).to_string()).collect(),
            write_via_hitl: vec!["workspace:node".to_string()],
            network: Some(NetworkPolicy::None),
        },
        vault_secrets: Vec::new(),
        events: None,
        public_routes: Vec::new(),
        resources: Some(ResourceQuotaSpec {
            cpu_millis: Some(1_000),
            memory_mib: Some(512),
            max_pids: Some(64),
            idle_timeout_sec: Some(600),
        }),
        capabilities: vec!["data".to_string(), "ui".to_string()],
        tools: Vec::new(),
        grade: Some(PluginGrade::G1),
        driver: Some(PluginDriver::Sidecar),
        capability_slots: vec![PluginCapabilitySlot::Data, PluginCapabilitySlot::Ui],
        ui_slots: vec![UiSlot::WorkspaceNode, UiSlot::EditorEmbed],
        widgets: Vec::new(),
        depends_on: vec![CORE_PLUGIN_WORKSPACE.to_string()],
        parent_plugin: Some(CORE_PLUGIN_WORKSPACE.to_string()),
    }
}

/// Builds the reference [`MediaPluginDescriptor`] for a given [`MediaPluginKind`].
#[must_use]
pub fn descriptor_for_kind(kind: MediaPluginKind) -> MediaPluginDescriptor {
    match kind {
        MediaPluginKind::Photos => MediaPluginDescriptor {
            kind,
            manifest: build_media_manifest(
                MEDIA_PLUGIN_PHOTOS,
                "photos",
                "照片瀑布流",
                "Photo Masonry",
                "EXIF 解析、时间轴与瀑布流相册视图；停用后自动降级为 core.workspace 原件文件卡。",
                "EXIF indexing, timeline, and masonry photo gallery; degrades safely to core.workspace file cards when disabled.",
                &["file:image/*"],
            ),
            workspace_node: WorkspaceNodeSlotDecl {
                kind: "photo".to_string(),
                title_zh_cn: "照片墙".to_string(),
                title_en: "Photo Masonry".to_string(),
                icon: "image".to_string(),
                uri_prefix: "fdb://<space>/file/".to_string(),
                mime_types: vec![
                    "image/jpeg".to_string(),
                    "image/png".to_string(),
                    "image/webp".to_string(),
                    "image/heic".to_string(),
                ],
                fallback_kind: MEDIA_FALLBACK_NODE_KIND.to_string(),
                create_command: "photos.create".to_string(),
                embed_slash_command: "/photos".to_string(),
            },
            editor_embed: EditorEmbedSlotDecl {
                embed_kind: "photos".to_string(),
                slash_command: "/photos".to_string(),
                renderer: "photo_masonry".to_string(),
                supported_modes: vec!["masonry".to_string(), "timeline".to_string()],
                supports_timestamp_anchor: false,
                fallback_mode: MEDIA_FALLBACK_EMBED_MODE.to_string(),
            },
        },
        MediaPluginKind::Videos => MediaPluginDescriptor {
            kind,
            manifest: build_media_manifest(
                MEDIA_PLUGIN_VIDEOS,
                "videos",
                "视频与字幕轴",
                "Video Subtitle Timeline",
                "原生视频播放、可检索字幕时间轴与文档时间戳嵌入；停用后降级为 core.workspace 原件文件卡。",
                "Native video player with searchable subtitle timeline and timestamped document embeds; degrades to core.workspace file cards when disabled.",
                &["file:video/*"],
            ),
            workspace_node: WorkspaceNodeSlotDecl {
                kind: "video".to_string(),
                title_zh_cn: "视频".to_string(),
                title_en: "Video".to_string(),
                icon: "video".to_string(),
                uri_prefix: "fdb://<space>/file/".to_string(),
                mime_types: vec![
                    "video/mp4".to_string(),
                    "video/quicktime".to_string(),
                    "video/webm".to_string(),
                ],
                fallback_kind: MEDIA_FALLBACK_NODE_KIND.to_string(),
                create_command: "videos.create".to_string(),
                embed_slash_command: "/video".to_string(),
            },
            editor_embed: EditorEmbedSlotDecl {
                embed_kind: "video".to_string(),
                slash_command: "/video".to_string(),
                renderer: "video_subtitle_timeline".to_string(),
                supported_modes: vec!["player".to_string(), "subtitles".to_string()],
                supports_timestamp_anchor: true,
                fallback_mode: MEDIA_FALLBACK_EMBED_MODE.to_string(),
            },
        },
        MediaPluginKind::Audio => MediaPluginDescriptor {
            kind,
            manifest: build_media_manifest(
                MEDIA_PLUGIN_AUDIO,
                "audio",
                "音频波形与会议合流",
                "Audio Waveform & Meeting Merger",
                "波形播放、发言人切分转写与会议纪要合流；停用后降级为 core.workspace 原件文件卡。",
                "Waveform audio player with speaker transcript merger; degrades safely to core.workspace file cards when disabled.",
                &["file:audio/*"],
            ),
            workspace_node: WorkspaceNodeSlotDecl {
                kind: "audio".to_string(),
                title_zh_cn: "音频".to_string(),
                title_en: "Audio".to_string(),
                icon: "audio-lines".to_string(),
                uri_prefix: "fdb://<space>/file/".to_string(),
                mime_types: vec![
                    "audio/mpeg".to_string(),
                    "audio/mp4".to_string(),
                    "audio/wav".to_string(),
                    "audio/ogg".to_string(),
                ],
                fallback_kind: MEDIA_FALLBACK_NODE_KIND.to_string(),
                create_command: "audio.create".to_string(),
                embed_slash_command: "/audio".to_string(),
            },
            editor_embed: EditorEmbedSlotDecl {
                embed_kind: "audio".to_string(),
                slash_command: "/audio".to_string(),
                renderer: "audio_waveform_merger".to_string(),
                supported_modes: vec!["waveform".to_string(), "transcript".to_string()],
                supports_timestamp_anchor: true,
                fallback_mode: MEDIA_FALLBACK_EMBED_MODE.to_string(),
            },
        },
        MediaPluginKind::Whiteboard => MediaPluginDescriptor {
            kind,
            manifest: build_media_manifest(
                MEDIA_PLUGIN_WHITEBOARD,
                "whiteboard",
                "空间白板",
                "Spatial Whiteboard",
                "轻量级自由画布、卡片连线与文档内联嵌入；停用后降级为 core.workspace 原件文件卡。",
                "Lightweight spatial canvas for cards and connectors; degrades safely to core.workspace file cards when disabled.",
                &["file:application/vnd.fdbase.whiteboard+json"],
            ),
            workspace_node: WorkspaceNodeSlotDecl {
                kind: "whiteboard".to_string(),
                title_zh_cn: "白板".to_string(),
                title_en: "Whiteboard".to_string(),
                icon: "layout-grid".to_string(),
                uri_prefix: "fdb://<space>/file/".to_string(),
                mime_types: vec![
                    "application/vnd.fdbase.whiteboard+json".to_string(),
                    "image/svg+xml".to_string(),
                ],
                fallback_kind: MEDIA_FALLBACK_NODE_KIND.to_string(),
                create_command: "whiteboard.create".to_string(),
                embed_slash_command: "/whiteboard".to_string(),
            },
            editor_embed: EditorEmbedSlotDecl {
                embed_kind: "whiteboard".to_string(),
                slash_command: "/whiteboard".to_string(),
                renderer: "spatial_canvas".to_string(),
                supported_modes: vec!["canvas".to_string(), "readonly".to_string()],
                supports_timestamp_anchor: false,
                fallback_mode: MEDIA_FALLBACK_EMBED_MODE.to_string(),
            },
        },
    }
}

/// Returns reference descriptors for all four flagship W30 media knowledge sub-plugins.
#[must_use]
pub fn flagship_media_plugin_descriptors() -> Vec<MediaPluginDescriptor> {
    MediaPluginKind::all()
        .into_iter()
        .map(descriptor_for_kind)
        .collect()
}

/// Looks up a flagship media sub-plugin descriptor by canonical plugin ID (`ext.*`).
#[must_use]
pub fn media_plugin_descriptor(plugin_id: &str) -> Option<MediaPluginDescriptor> {
    MediaPluginKind::from_plugin_id(plugin_id).map(descriptor_for_kind)
}

/// Resolves how a media workspace node or `fdb-embed` block should be presented under ADR-0005.
///
/// - When `plugin_id` is a registered flagship media sub-plugin AND present in `enabled_plugins`,
///   returns an [`MediaPresentationStatus::Active`] presentation carrying the plugin's
///   `workspace_node` and `editor_embed` slot declarations.
/// - When `plugin_id` is disabled (or unrecognized), deterministically degrades to `core.workspace`'s
///   standard File original card (`active_plugin: "core.workspace"`, `fallback_plugin: "core.workspace"`,
///   `degraded: true`, `node_kind: "file"`, `embed_mode: "file_card"`) while preserving
///   `original_file_uri` verbatim with zero data loss.
#[must_use]
pub fn resolve_media_node_presentation<S: AsRef<str>>(
    plugin_id: &str,
    enabled_plugins: &[S],
    original_file_uri: &str,
) -> MediaNodePresentation {
    let is_enabled = enabled_plugins
        .iter()
        .any(|candidate| candidate.as_ref() == plugin_id);

    match media_plugin_descriptor(plugin_id) {
        Some(descriptor) if is_enabled => {
            let embed_mode = descriptor
                .editor_embed
                .supported_modes
                .first()
                .cloned()
                .unwrap_or_else(|| descriptor.editor_embed.renderer.clone());
            MediaNodePresentation {
                status: MediaPresentationStatus::Active,
                requested_plugin: plugin_id.to_string(),
                active_plugin: descriptor.manifest.id.clone(),
                fallback_plugin: MEDIA_FALLBACK_PLUGIN.to_string(),
                degraded: false,
                degradation_reason: None,
                original_file_uri: original_file_uri.to_string(),
                node_kind: descriptor.workspace_node.kind.clone(),
                icon: descriptor.workspace_node.icon.clone(),
                embed_mode,
                ui_slots: descriptor.manifest.ui_slots.clone(),
                workspace_node_slot: Some(descriptor.workspace_node),
                editor_embed_slot: Some(descriptor.editor_embed),
                reenable_hint: None,
            }
        }
        Some(descriptor) => MediaNodePresentation {
            status: MediaPresentationStatus::DegradedToKbFile,
            requested_plugin: plugin_id.to_string(),
            active_plugin: MEDIA_FALLBACK_PLUGIN.to_string(),
            fallback_plugin: MEDIA_FALLBACK_PLUGIN.to_string(),
            degraded: true,
            degradation_reason: Some(MediaDegradationReason::PluginDisabled),
            original_file_uri: original_file_uri.to_string(),
            node_kind: descriptor.workspace_node.fallback_kind,
            icon: MEDIA_FALLBACK_ICON.to_string(),
            embed_mode: descriptor.editor_embed.fallback_mode,
            ui_slots: Vec::new(),
            workspace_node_slot: None,
            editor_embed_slot: None,
            reenable_hint: Some(format!(
                "Enable '{}' in Space Plugins to restore {} view; original file remains accessible via {}.",
                descriptor.manifest.id, descriptor.workspace_node.title_en, MEDIA_FALLBACK_PLUGIN
            )),
        },
        None => MediaNodePresentation {
            status: MediaPresentationStatus::DegradedToKbFile,
            requested_plugin: plugin_id.to_string(),
            active_plugin: MEDIA_FALLBACK_PLUGIN.to_string(),
            fallback_plugin: MEDIA_FALLBACK_PLUGIN.to_string(),
            degraded: true,
            degradation_reason: Some(MediaDegradationReason::UnknownMediaPlugin),
            original_file_uri: original_file_uri.to_string(),
            node_kind: MEDIA_FALLBACK_NODE_KIND.to_string(),
            icon: MEDIA_FALLBACK_ICON.to_string(),
            embed_mode: MEDIA_FALLBACK_EMBED_MODE.to_string(),
            ui_slots: Vec::new(),
            workspace_node_slot: None,
            editor_embed_slot: None,
            reenable_hint: Some(format!(
                "Media plugin '{plugin_id}' is not installed; displaying original file via {MEDIA_FALLBACK_PLUGIN}."
            )),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::validate_constitution;

    #[test]
    fn flagship_manifests_pass_v2_and_constitution_validation()
    -> Result<(), Box<dyn std::error::Error>> {
        let descriptors = flagship_media_plugin_descriptors();
        assert_eq!(descriptors.len(), 4);

        let ids: Vec<&str> = descriptors.iter().map(|d| d.manifest.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                MEDIA_PLUGIN_PHOTOS,
                MEDIA_PLUGIN_VIDEOS,
                MEDIA_PLUGIN_AUDIO,
                MEDIA_PLUGIN_WHITEBOARD,
            ]
        );

        for desc in &descriptors {
            desc.manifest.validate()?;
            validate_constitution(&desc.manifest)?;
            assert_eq!(desc.manifest.depends_on, vec![CORE_PLUGIN_WORKSPACE]);
            assert_eq!(
                desc.manifest.ui_slots,
                vec![UiSlot::WorkspaceNode, UiSlot::EditorEmbed]
            );
            assert_eq!(desc.workspace_node.fallback_kind, MEDIA_FALLBACK_NODE_KIND);
            assert_eq!(desc.editor_embed.fallback_mode, MEDIA_FALLBACK_EMBED_MODE);
            assert!(!desc.workspace_node.mime_types.is_empty());
        }
        Ok(())
    }

    #[test]
    fn resolves_active_presentation_for_all_four_enabled_media_plugins() {
        let enabled = [
            MEDIA_PLUGIN_PHOTOS,
            MEDIA_PLUGIN_VIDEOS,
            MEDIA_PLUGIN_AUDIO,
            MEDIA_PLUGIN_WHITEBOARD,
        ];
        let cases = [
            (
                MEDIA_PLUGIN_PHOTOS,
                "fdb://space_1/file/img_01",
                "photo",
                "photo_masonry",
                "masonry",
                false,
            ),
            (
                MEDIA_PLUGIN_VIDEOS,
                "fdb://space_1/file/vid_02",
                "video",
                "video_subtitle_timeline",
                "player",
                true,
            ),
            (
                MEDIA_PLUGIN_AUDIO,
                "fdb://space_1/file/aud_03",
                "audio",
                "audio_waveform_merger",
                "waveform",
                true,
            ),
            (
                MEDIA_PLUGIN_WHITEBOARD,
                "fdb://space_1/file/wb_04",
                "whiteboard",
                "spatial_canvas",
                "canvas",
                false,
            ),
        ];

        for (plugin_id, uri, expected_kind, expected_renderer, expected_mode, has_ts) in cases {
            let res = resolve_media_node_presentation(plugin_id, &enabled, uri);
            assert_eq!(res.status, MediaPresentationStatus::Active);
            assert_eq!(res.requested_plugin, plugin_id);
            assert_eq!(res.active_plugin, plugin_id);
            assert_eq!(res.fallback_plugin, CORE_PLUGIN_WORKSPACE);
            assert!(!res.degraded);
            assert_eq!(res.degradation_reason, None);
            assert_eq!(res.original_file_uri, uri);
            assert_eq!(res.node_kind, expected_kind);
            assert_eq!(res.embed_mode, expected_mode);
            assert_eq!(
                res.ui_slots,
                vec![UiSlot::WorkspaceNode, UiSlot::EditorEmbed]
            );
            assert!(res.reenable_hint.is_none());

            let Some(node_slot) = res.workspace_node_slot else {
                panic!("expected active workspace_node_slot for {plugin_id}");
            };
            assert_eq!(node_slot.kind, expected_kind);

            let Some(embed_slot) = res.editor_embed_slot else {
                panic!("expected active editor_embed_slot for {plugin_id}");
            };
            assert_eq!(embed_slot.renderer, expected_renderer);
            assert_eq!(embed_slot.supports_timestamp_anchor, has_ts);
        }
    }

    #[test]
    fn degrades_all_four_media_plugins_to_core_workspace_file_when_disabled() {
        let enabled_others: Vec<String> = vec![CORE_PLUGIN_WORKSPACE.to_string()];

        for kind in MediaPluginKind::all() {
            let plugin_id = kind.plugin_id();
            let uri = format!("fdb://space_prod/file/orig_{}", plugin_id.replace('.', "_"));
            let res = resolve_media_node_presentation(plugin_id, &enabled_others, &uri);

            assert_eq!(res.status, MediaPresentationStatus::DegradedToKbFile);
            assert_eq!(res.requested_plugin, plugin_id);
            assert_eq!(res.active_plugin, CORE_PLUGIN_WORKSPACE);
            assert_eq!(res.fallback_plugin, CORE_PLUGIN_WORKSPACE);
            assert!(res.degraded);
            assert_eq!(
                res.degradation_reason,
                Some(MediaDegradationReason::PluginDisabled)
            );
            assert_eq!(res.original_file_uri, uri);
            assert_eq!(res.node_kind, MEDIA_FALLBACK_NODE_KIND);
            assert_eq!(res.icon, MEDIA_FALLBACK_ICON);
            assert_eq!(res.embed_mode, MEDIA_FALLBACK_EMBED_MODE);
            assert!(res.ui_slots.is_empty());
            assert!(res.workspace_node_slot.is_none());
            assert!(res.editor_embed_slot.is_none());
            assert!(res.reenable_hint.as_deref().is_some_and(|hint| {
                hint.contains(plugin_id) && hint.contains(CORE_PLUGIN_WORKSPACE)
            }));
        }
    }

    #[test]
    fn degrades_only_disabled_plugin_when_subset_enabled_and_handles_unknown_plugin() {
        let only_photos = [MEDIA_PLUGIN_PHOTOS];

        let active = resolve_media_node_presentation(
            MEDIA_PLUGIN_PHOTOS,
            &only_photos,
            "fdb://space_1/file/p1",
        );
        assert!(!active.degraded);
        assert_eq!(active.active_plugin, MEDIA_PLUGIN_PHOTOS);

        let degraded = resolve_media_node_presentation(
            MEDIA_PLUGIN_VIDEOS,
            &only_photos,
            "fdb://space_1/file/v1",
        );
        assert!(degraded.degraded);
        assert_eq!(degraded.active_plugin, CORE_PLUGIN_WORKSPACE);
        assert_eq!(degraded.fallback_plugin, CORE_PLUGIN_WORKSPACE);
        assert_eq!(degraded.original_file_uri, "fdb://space_1/file/v1");
        assert_eq!(
            degraded.degradation_reason,
            Some(MediaDegradationReason::PluginDisabled)
        );

        let unknown = resolve_media_node_presentation(
            "ext.unknown-3d",
            &["ext.unknown-3d"],
            "fdb://space_1/file/m1",
        );
        assert!(unknown.degraded);
        assert_eq!(unknown.active_plugin, CORE_PLUGIN_WORKSPACE);
        assert_eq!(unknown.fallback_plugin, CORE_PLUGIN_WORKSPACE);
        assert_eq!(unknown.original_file_uri, "fdb://space_1/file/m1");
        assert_eq!(
            unknown.degradation_reason,
            Some(MediaDegradationReason::UnknownMediaPlugin)
        );
    }
}
