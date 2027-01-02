//! Pure-protocol Sans-I/O communication channel adapter contract and email cleaner (ADR-0012).

pub mod adapter;
pub mod mail_clean;
pub mod mime;

pub use adapter::{
    AdapterCaps, AdapterContext, ChannelAdapter, ChannelError, ChannelFuture, ChannelProtocol,
    InboundAttachment, InboundBatch, InboundMessage, MAX_INBOUND_BODY_BYTES, MessageVisibility,
    OutboundDispatch, OutboundReceipt, ParticipantRef, ParticipantRole, SourceCeiling, SyncCursor,
    dispatch_outbound_guarded,
};
pub use mail_clean::{
    BodyPresentation, CleanedEmail, ConversationRoute, ConversationSpaceKind, FoldReason,
    MailCleanConfig, clean_email, normalize_subject, resolve_conversation_route,
    strip_quoted_reply_chain, strip_signature_and_disclaimer,
};
