//! Strongly-typed UUID identifiers shared across all FDBase crates and OpenAPI schemas.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

macro_rules! define_id {
    ($name:ident, $doc:literal) => {
        #[doc = $doc]
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
        #[serde(transparent)]
        pub struct $name(pub Uuid);

        impl $name {
            #[must_use]
            pub fn new() -> Self {
                Self(Uuid::new_v4())
            }

            #[must_use]
            pub const fn from_uuid(id: Uuid) -> Self {
                Self(id)
            }

            #[must_use]
            pub const fn as_uuid(&self) -> Uuid {
                self.0
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::new()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                self.0.fmt(f)
            }
        }

        impl From<Uuid> for $name {
            fn from(value: Uuid) -> Self {
                Self(value)
            }
        }

        impl FromStr for $name {
            type Err = uuid::Error;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Uuid::parse_str(s).map(Self)
            }
        }
    };
}

define_id!(OrgId, "Strongly-typed organization identifier.");
define_id!(UserId, "Strongly-typed user identifier.");
define_id!(SpaceId, "Strongly-typed workspace/space identifier.");
define_id!(ConversationId, "Strongly-typed conversation identifier.");
define_id!(ApprovalId, "Strongly-typed HITL approval identifier.");
define_id!(MessageId, "Strongly-typed chat message identifier.");
define_id!(ProviderId, "Strongly-typed LLM provider identifier.");
define_id!(
    SecretId,
    "Strongly-typed encrypted vault secret identifier."
);
define_id!(
    SessionId,
    "Strongly-typed authenticated session identifier."
);
define_id!(UpdateJobId, "Strongly-typed updater job identifier.");
define_id!(FolderId, "Strongly-typed knowledge base folder identifier.");
define_id!(
    DocumentId,
    "Strongly-typed knowledge base document identifier."
);
define_id!(TableId, "Strongly-typed structured data table identifier.");
define_id!(FieldId, "Strongly-typed structured table field identifier.");
define_id!(
    RecordId,
    "Strongly-typed structured table record identifier."
);
define_id!(
    CalendarId,
    "Unique identifier for a calendar within a space."
);
define_id!(CalendarEventId, "Unique identifier for a calendar event.");
define_id!(MeetingId, "Unique identifier for a meeting record.");
define_id!(
    MeetingActionItemId,
    "Unique identifier for a meeting action item."
);
define_id!(ProjectId, "Unique identifier for a project within a space.");
define_id!(MilestoneId, "Unique identifier for a project milestone.");
define_id!(TaskId, "Unique identifier for a project task.");
define_id!(
    CollabThreadId,
    "Unique identifier for an anchored collaboration annotation thread."
);
define_id!(
    CollabCommentId,
    "Unique identifier for a comment inside a collaboration thread."
);
define_id!(
    RefineryDocumentId,
    "Unique identifier for an asynchronous document refinery record."
);
define_id!(
    RefineryChunkId,
    "Unique identifier for an extracted document chunk with layout provenance."
);
define_id!(
    RagDocumentId,
    "Unique identifier for an indexed RAG document record."
);
define_id!(
    RagChunkId,
    "Unique identifier for an indexed RAG text+embedding chunk."
);
define_id!(
    GitKbRepoId,
    "Unique identifier for a space-bound GitKB repository configuration."
);
define_id!(
    GitKbSyncRunId,
    "Unique identifier for a GitKB pull/push sync execution record."
);
define_id!(
    WorkflowId,
    "Unique identifier for a persisted workflow definition."
);
define_id!(
    WorkflowRunId,
    "Unique identifier for a checkpointed workflow execution run."
);
define_id!(
    WorkflowStepRunId,
    "Unique identifier for a single step execution within a workflow run."
);
define_id!(
    OntologyObjectTypeId,
    "Unique identifier for an ontology object type definition."
);
define_id!(
    OntologyLinkTypeId,
    "Unique identifier for an ontology link type definition."
);
define_id!(
    OntologyActionTypeId,
    "Unique identifier for an ontology kinetic action type definition."
);
define_id!(
    OntologyObjectId,
    "Unique identifier for an ontology object instance."
);
define_id!(
    OntologyLinkId,
    "Unique identifier for an ontology link instance."
);
define_id!(
    OntologyActionRunId,
    "Unique identifier for an ontology kinetic action execution record."
);
define_id!(
    ConnectorId,
    "Unique identifier for a space-scoped external connector."
);
define_id!(
    ConnectorSyncRunId,
    "Unique identifier for a connector inbound sync or outbound writeback run."
);
define_id!(
    ChannelBindingId,
    "Unique identifier for an external IM or webhook channel binding."
);
define_id!(
    ChannelCardId,
    "Unique identifier for an interactive IM approval card."
);
define_id!(
    DevStudioProbeId,
    "Unique identifier for a DevStudio diagnostic probe execution."
);
define_id!(
    FitoutInstallId,
    "Unique identifier for an installed fitout, template, or theme pack."
);
define_id!(
    OverlayRevisionId,
    "Unique identifier for an RFC 7396 overlay patch revision."
);
