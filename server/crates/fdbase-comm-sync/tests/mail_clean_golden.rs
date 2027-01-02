//! Golden test suite for `fdbase-comm-sync` (ADR-0012 Slice P2):
//! - Multilingual (EN/ZH) multi-turn reply & forwarded email cleaning
//! - Signature & confidentiality disclaimer stripping
//! - CC multi-party vs. 1v1 conversation routing with `In-Reply-To` / `References`
//! - Long HTML & tabular HTML summary folding + bulk/newsletter detection
//! - Hostile oversized / deeply nested / malformed input bounds
//! - Mandatory low-trust `SourceCeiling` & `internal_only` outbound egress guardrails

use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use chrono::Utc;
use fdbase_comm_sync::{
    AdapterCaps, AdapterContext, BodyPresentation, ChannelAdapter, ChannelError, ChannelFuture,
    ChannelProtocol, ConversationSpaceKind, FoldReason, MailCleanConfig, MessageVisibility,
    OutboundDispatch, OutboundReceipt, ParticipantRef, ParticipantRole, SourceCeiling, clean_email,
    dispatch_outbound_guarded,
};
use fdbase_proto::dto::approvals::TrustCeiling;
use serde_json::json;

#[test]
fn golden_english_multiturn_reply_signature_and_attachment_card() {
    let pdf_bytes = b"%PDF-1.7 mock quarterly budget attachment bytes";
    let pdf_b64 = STANDARD.encode(pdf_bytes);

    let raw = format!(
        concat!(
            "Message-ID: <reply-2@acme.example>\r\n",
            "In-Reply-To: <root-1@acme.example>\r\n",
            "References: <root-1@acme.example>\r\n",
            "Date: Sat, 02 Jan 2027 09:30:00 +0000\r\n",
            "From: \"Alice Chen\" <alice@acme.example>\r\n",
            "To: Bob Li <bob@acme.example>\r\n",
            "Subject: Re: Fwd: Q1 Budget Sign-Off\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"bnd_en_1\"\r\n",
            "\r\n",
            "--bnd_en_1\r\n",
            "Content-Type: text/plain; charset=\"utf-8\"\r\n",
            "\r\n",
            "Looks great, let's lock the revised numbers today.\r\n",
            "I attached the signed breakdown for finance.\r\n",
            "\r\n",
            "-- \r\n",
            "Alice Chen | VP Operations\r\n",
            "Phone: +1-555-0100\r\n",
            "\r\n",
            "On Fri, Jan 1, 2027 at 5:12 PM Bob Li <bob@acme.example>\r\n",
            "wrote:\r\n",
            "> Hi Alice,\r\n",
            "> Please confirm the Q1 allocation before Monday.\r\n",
            "> > Previous thread line that should be stripped.\r\n",
            "\r\n",
            "--bnd_en_1\r\n",
            "Content-Type: application/pdf; name=\"Q1-Budget.pdf\"\r\n",
            "Content-Disposition: attachment; filename=\"Q1-Budget.pdf\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "{pdf_b64}\r\n",
            "--bnd_en_1--\r\n"
        ),
        pdf_b64 = pdf_b64
    );

    let cleaned = clean_email(raw.as_bytes(), &MailCleanConfig::default())
        .expect("valid English multipart email should parse");

    assert_eq!(cleaned.subject.as_deref(), Some("Q1 Budget Sign-Off"));
    assert_eq!(
        cleaned.cleaned_body,
        "Looks great, let's lock the revised numbers today.\nI attached the signed breakdown for finance."
    );
    assert!(cleaned.stripped_quote_chain);
    assert!(cleaned.stripped_signature);
    assert_eq!(cleaned.presentation, BodyPresentation::Inline);
    assert!(!cleaned.is_folded_bulk);

    assert_eq!(cleaned.attachments.len(), 1);
    assert_eq!(cleaned.attachments[0].filename, "Q1-Budget.pdf");
    assert_eq!(cleaned.attachments[0].content_type, "application/pdf");
    assert_eq!(cleaned.attachments[0].size_bytes, pdf_bytes.len() as u64);
    assert!(cleaned.attachments[0].sha256.is_some());

    assert_eq!(cleaned.route.space_kind, ConversationSpaceKind::Direct);
    assert_eq!(
        cleaned.route.thread_root_external_id.as_deref(),
        Some("<root-1@acme.example>")
    );

    let inbound = cleaned
        .into_inbound_message("imap-primary", SourceCeiling::AskHitl)
        .expect("inbound conversion should succeed");
    assert_eq!(inbound.protocol, ChannelProtocol::Email);
    assert_eq!(inbound.source_ceiling, SourceCeiling::AskHitl);
    assert_eq!(
        inbound.source_ceiling.effective_with(TrustCeiling::Allow),
        TrustCeiling::Ask
    );
    assert!(inbound.source_ceiling.strips_allow_always());
}

#[test]
fn golden_chinese_forwarded_chain_outlook_and_disclaimer() {
    let zh_subject_b64 = STANDARD.encode("回复：转发：[外部] 客户上线排期确认");
    let zh_from_b64 = STANDARD.encode("王敏");
    let body_text = concat!(
        "张总您好，\r\n",
        "\r\n",
        "研发侧已确认周三下午完成灰度发布，风险点已清零。\r\n",
        "\r\n",
        "发自我的iPhone\r\n",
        "\r\n",
        "本邮件及其附件仅限指定收件人阅读，禁止未经授权转发。\r\n",
        "\r\n",
        "------------------ 原始邮件 ------------------\r\n",
        "发件人: 李强 <liqiang@partner.example>\r\n",
        "发送时间: 2027年1月2日(星期六) 上午10:15\r\n",
        "收件人: 王敏 <wangmin@corp.example>\r\n",
        "主题: 客户上线排期确认\r\n",
        "\r\n",
        "请帮忙确认下周上线窗口。\r\n",
        "\r\n",
        "-----Original Message-----\r\n",
        "From: Zhang Wei <zhangwei@corp.example>\r\n",
        "Sent: Friday, January 1, 2027 4:00 PM\r\n",
        "To: Li Qiang <liqiang@partner.example>\r\n",
        "Subject: Launch window\r\n",
        "\r\n",
        "Earlier nested Outlook thread.\r\n"
    );
    let body_b64 = STANDARD.encode(body_text.as_bytes());

    let raw = format!(
        concat!(
            "Message-ID: <zh-fwd-1@corp.example>\r\n",
            "Date: Sat, 02 Jan 2027 11:20:00 +0800\r\n",
            "From: =?UTF-8?B?{zh_from_b64}?= <wangmin@corp.example>\r\n",
            "To: zhangwei@corp.example\r\n",
            "Subject: =?UTF-8?B?{zh_subject_b64}?=\r\n",
            "Content-Type: text/plain; charset=UTF-8\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "{body_b64}\r\n"
        ),
        zh_from_b64 = zh_from_b64,
        zh_subject_b64 = zh_subject_b64,
        body_b64 = body_b64
    );

    let cleaned = clean_email(raw.as_bytes(), &MailCleanConfig::default())
        .expect("Chinese forwarded email should parse");

    assert_eq!(cleaned.subject.as_deref(), Some("客户上线排期确认"));
    assert_eq!(cleaned.sender.display_name.as_deref(), Some("王敏"));
    assert_eq!(cleaned.sender.handle, "wangmin@corp.example");
    assert_eq!(
        cleaned.cleaned_body,
        "张总您好，\n\n研发侧已确认周三下午完成灰度发布，风险点已清零。"
    );
    assert!(cleaned.stripped_quote_chain);
    assert!(cleaned.stripped_signature);
    assert!(!cleaned.cleaned_body.contains("原始邮件"));
    assert!(!cleaned.cleaned_body.contains("Original Message"));
    assert!(!cleaned.cleaned_body.contains("发自我的iPhone"));
    assert!(!cleaned.cleaned_body.contains("本邮件及其附件"));
}

#[test]
fn golden_cc_multiparty_routing_vs_direct_routing() {
    let direct_1 = concat!(
        "Message-ID: <d1@acme.example>\r\n",
        "From: alice@acme.example\r\n",
        "To: bob@acme.example\r\n",
        "Subject: Quick question\r\n",
        "\r\n",
        "Are we still on for 3pm?\r\n"
    );
    let direct_2 = concat!(
        "Message-ID: <d2@acme.example>\r\n",
        "In-Reply-To: <d1@acme.example>\r\n",
        "References: <d1@acme.example>\r\n",
        "From: bob@acme.example\r\n",
        "To: alice@acme.example\r\n",
        "Subject: Re: Quick question\r\n",
        "\r\n",
        "Yes, see you then!\r\n"
    );
    let cc_group_1 = concat!(
        "Message-ID: <g2@acme.example>\r\n",
        "In-Reply-To: <g1@acme.example>\r\n",
        "References: <g0@acme.example> <g1@acme.example>\r\n",
        "From: alice@acme.example\r\n",
        "To: bob@acme.example\r\n",
        "Cc: carol@acme.example, \"Dave, Ops\" <dave@acme.example>\r\n",
        "Subject: Re: Release checklist\r\n",
        "\r\n",
        "Looping in Carol and Dave for infra sign-off.\r\n",
        "\r\n",
        "在 2027年1月2日 09:00，Bob 写道：\r\n",
        "> 麻烦拉上运维一起看。\r\n"
    );
    let cc_group_2 = concat!(
        "Message-ID: <g3@acme.example>\r\n",
        "In-Reply-To: <g2@acme.example>\r\n",
        "References: <g0@acme.example> <g1@acme.example> <g2@acme.example>\r\n",
        "From: carol@acme.example\r\n",
        "To: alice@acme.example, bob@acme.example\r\n",
        "Cc: dave@acme.example\r\n",
        "Subject: Re: Release checklist\r\n",
        "\r\n",
        "Infra checks are green.\r\n"
    );

    let cfg = MailCleanConfig::default();
    let c_d1 = clean_email(direct_1.as_bytes(), &cfg).expect("d1");
    let c_d2 = clean_email(direct_2.as_bytes(), &cfg).expect("d2");
    let c_g1 = clean_email(cc_group_1.as_bytes(), &cfg).expect("g1");
    let c_g2 = clean_email(cc_group_2.as_bytes(), &cfg).expect("g2");

    // 1v1 messages merge into the same direct conversation key with thread root preserved.
    assert_eq!(c_d1.route.space_kind, ConversationSpaceKind::Direct);
    assert_eq!(c_d2.route.space_kind, ConversationSpaceKind::Direct);
    assert_eq!(c_d1.route.conversation_key, c_d2.route.conversation_key);
    assert_eq!(
        c_d2.route.thread_root_external_id.as_deref(),
        Some("<d1@acme.example>")
    );

    // CC multi-party thread routes consistently to the same group key with 4 deduplicated members.
    assert_eq!(c_g1.route.space_kind, ConversationSpaceKind::Group);
    assert_eq!(c_g2.route.space_kind, ConversationSpaceKind::Group);
    assert_eq!(c_g1.route.conversation_key, c_g2.route.conversation_key);
    assert_ne!(c_g1.route.conversation_key, c_d1.route.conversation_key);
    assert_eq!(
        c_g1.route.thread_root_external_id.as_deref(),
        Some("<g0@acme.example>")
    );
    assert_eq!(
        c_g2.route.thread_root_external_id.as_deref(),
        Some("<g0@acme.example>")
    );
    assert_eq!(c_g1.route.participants.len(), 4);
    assert_eq!(
        c_g1.cleaned_body,
        "Looping in Carol and Dave for infra sign-off."
    );
}

#[test]
fn golden_long_html_table_email_folds_summary_and_strips_scripts() {
    let mut rows = String::new();
    for i in 1..=15 {
        rows.push_str(&format!(
            "<tr><td>ITEM-{i:02}</td><td>Cloud Compute Cluster Node {i}</td><td>$1,200.00</td></tr>"
        ));
    }
    let html = format!(
        concat!(
            "<html><head><title>Monthly Statement</title>",
            "<style>table {{ border-collapse: collapse; }}</style>",
            "<script>alert('xss-must-be-stripped');</script></head>",
            "<body>",
            "<h2>Monthly Infrastructure Billing Statement</h2>",
            "<p>Please review the itemized charges for December &amp; January below.</p>",
            "<table><thead><tr><th>Code</th><th>Service</th><th>Amount</th></tr></thead>",
            "<tbody>{rows}</tbody></table>",
            "<p>CONFIDENTIALITY NOTICE: This automated billing notice is confidential.</p>",
            "</body></html>"
        ),
        rows = rows
    );
    let raw = format!(
        concat!(
            "Message-ID: <bill-2027-01@billing.example>\r\n",
            "Date: Sat, 02 Jan 2027 01:00:00 +0000\r\n",
            "From: Billing System <noreply@billing.example>\r\n",
            "To: finance@acme.example\r\n",
            "List-Unsubscribe: <https://billing.example/unsubscribe>\r\n",
            "Subject: Monthly Infrastructure Statement\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "{html}\r\n"
        ),
        html = html
    );

    let cfg = MailCleanConfig {
        summary_max_chars: 160,
        ..MailCleanConfig::default()
    };
    let cleaned = clean_email(raw.as_bytes(), &cfg).expect("HTML table email should parse");

    assert!(cleaned.is_folded_bulk);
    assert!(!cleaned.cleaned_body.contains("alert('xss"));
    assert!(!cleaned.cleaned_body.contains("border-collapse"));
    assert!(!cleaned.cleaned_body.contains("CONFIDENTIALITY NOTICE"));
    assert!(cleaned.cleaned_body.contains("December & January"));

    match &cleaned.presentation {
        BodyPresentation::FoldedSummary {
            summary,
            full_text_chars,
            reason,
        } => {
            assert_eq!(*reason, FoldReason::ComplexHtmlTable);
            assert!(summary.chars().count() <= 160);
            assert!(summary.ends_with('…'));
            assert!(*full_text_chars > 160);
        }
        BodyPresentation::Inline => panic!("expected tabular HTML email to fold into summary"),
    }

    let inbound = cleaned
        .into_inbound_message("imap-billing", SourceCeiling::ReadOnly)
        .expect("inbound conversion");
    assert!(inbound.is_folded_bulk);
    assert!(inbound.html_summary.is_some());
    assert_eq!(
        inbound.source_ceiling.effective_with(TrustCeiling::Allow),
        TrustCeiling::Read
    );
}

#[test]
fn hostile_oversized_and_deeply_nested_inputs_are_bounded_without_panics() {
    // 1. Oversized raw email rejected immediately with PayloadTooLarge.
    let small_cfg = MailCleanConfig {
        max_raw_bytes: 1024,
        ..MailCleanConfig::default()
    };
    let huge = vec![b'A'; 4096];
    let err = clean_email(&huge, &small_cfg).expect_err("oversized payload must be rejected");
    assert_eq!(
        err,
        ChannelError::PayloadTooLarge {
            actual: 4096,
            limit: 1024
        }
    );

    // 2. Empty input rejected cleanly.
    assert!(matches!(
        clean_email(b"", &MailCleanConfig::default()),
        Err(ChannelError::MalformedMessage(_))
    ));

    // 3. Deeply nested multipart (20 levels > MAX_MIME_DEPTH) terminates cleanly without stack overflow.
    let mut nested = String::from(
        "From: hostile@evil.example\r\nTo: victim@acme.example\r\nSubject: Depth Bomb\r\n",
    );
    for depth in 0..20 {
        nested.push_str(&format!(
            "Content-Type: multipart/mixed; boundary=\"b{depth}\"\r\n\r\n--b{depth}\r\n"
        ));
    }
    nested.push_str("Content-Type: text/plain\r\n\r\ninner payload\r\n");
    for depth in (0..20).rev() {
        nested.push_str(&format!("--b{depth}--\r\n"));
    }
    let nested_result = clean_email(nested.as_bytes(), &MailCleanConfig::default())
        .expect("deeply nested multipart must truncate safely without panicking");
    assert_eq!(nested_result.sender.handle, "hostile@evil.example");

    // 4. Malformed base64 / invalid UTF-8 bytes do not panic.
    let mut bad_utf8 = b"From: fuzz@example.com\r\nTo: u@example.com\r\nContent-Transfer-Encoding: base64\r\n\r\n!!!not-valid-base64!!!\xff\xfe\xfd".to_vec();
    bad_utf8.extend_from_slice(b"\r\n");
    let malformed = clean_email(&bad_utf8, &MailCleanConfig::default())
        .expect("malformed base64/utf8 should degrade lossily without panicking");
    assert!(!malformed.cleaned_body.is_empty());

    // 5. MIME part bomb (> MAX_MIME_PARTS) caps extracted attachments cleanly.
    let mut part_bomb = String::from(
        "From: bomb@evil.example\r\nTo: victim@acme.example\r\nContent-Type: multipart/mixed; boundary=\"pb\"\r\n\r\n",
    );
    for idx in 0..80 {
        part_bomb.push_str(&format!(
            "--pb\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"f{idx}.bin\"\r\n\r\nDATA\r\n"
        ));
    }
    part_bomb.push_str("--pb--\r\n");
    let bomb_cleaned = clean_email(part_bomb.as_bytes(), &MailCleanConfig::default())
        .expect("MIME part bomb must truncate safely");
    assert!(bomb_cleaned.attachments.len() < 80);
}

#[test]
fn golden_quoted_printable_and_rfc5987_attachment_filename() {
    let raw = concat!(
        "Message-ID: <qp-1@acme.example>\r\n",
        "From: sender@acme.example\r\n",
        "To: receiver@acme.example\r\n",
        "Subject: =?UTF-8?Q?Re:_Weekly_Sync_=E6=91=98=E8=A6=81?=\r\n",
        "Content-Type: multipart/mixed; boundary=\"qp_bnd\"\r\n",
        "\r\n",
        "--qp_bnd\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "Content-Transfer-Encoding: quoted-printable\r\n",
        "\r\n",
        "Hello=20team,=\r\n",
        " here is the Q1 plan.\r\n",
        "\r\n",
        "Best regards,\r\n",
        "Sender Name\r\n",
        "Engineering\r\n",
        "--qp_bnd\r\n",
        "Content-Type: text/csv\r\n",
        "Content-Disposition: attachment; filename*=UTF-8''%E6%8A%A5%E4%BB%B7%E5%8D%95.csv\r\n",
        "\r\n",
        "col1,col2\r\n1,2\r\n",
        "--qp_bnd--\r\n"
    );

    let cleaned = clean_email(raw.as_bytes(), &MailCleanConfig::default())
        .expect("quoted-printable email should parse");
    assert_eq!(cleaned.subject.as_deref(), Some("Weekly Sync 摘要"));
    assert_eq!(cleaned.cleaned_body, "Hello team, here is the Q1 plan.");
    assert!(cleaned.stripped_signature);
    assert_eq!(cleaned.attachments.len(), 1);
    assert_eq!(cleaned.attachments[0].filename, "报价单.csv");
}

#[test]
fn reference_webhook_adapter_manifest_respects_vendor_neutral_v2_contract() {
    let manifest_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../plugins/templates/channel-webhook-adapter/fdbase-extension.json");
    let raw = std::fs::read_to_string(&manifest_path)
        .expect("channel-webhook-adapter manifest should exist");
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).expect("manifest must be valid JSON");

    assert_eq!(parsed["schemaVersion"], "fdbase.ext/v2");
    assert_eq!(parsed["grade"], "G1");
    assert_eq!(parsed["runtime"]["transport"], "http_webhook");
    assert_eq!(parsed["permissions"]["network"], "allowlist");

    let egress = parsed["permissions"]["egressDomains"]
        .as_array()
        .expect("egressDomains must be array");
    assert!(!egress.is_empty());
    for domain in egress {
        let host = domain.as_str().expect("domain must be string");
        assert_ne!(host, "*");
        assert!(!host.contains("feishu"));
        assert!(!host.contains("weixin"));
        assert!(!host.contains("wechat"));
        assert!(!host.contains("dingtalk"));
    }

    let subscribes = parsed["events"]["subscribes"]
        .as_array()
        .expect("events.subscribes must be array");
    assert!(subscribes.iter().all(|s| s.as_str() != Some("*")));
}

struct CountingOutboundAdapter {
    calls: AtomicUsize,
}

impl ChannelAdapter for CountingOutboundAdapter {
    fn adapter_id(&self) -> &str {
        "webhook-generic"
    }

    fn protocol(&self) -> ChannelProtocol {
        ChannelProtocol::PluginChannel
    }

    fn capabilities(&self) -> AdapterCaps {
        AdapterCaps::PUSH_WEBHOOK | AdapterCaps::SEND_OUTBOUND
    }

    fn send_outbound<'a>(
        &'a self,
        _ctx: &'a AdapterContext,
        dispatch: OutboundDispatch,
    ) -> ChannelFuture<'a, Result<OutboundReceipt, ChannelError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            Ok(OutboundReceipt {
                external_message_id: format!("ext-{}", dispatch.idempotency_key),
                accepted_at: Utc::now(),
                remote_cursor: None,
            })
        })
    }
}

#[test]
fn guarded_outbound_dispatch_blocks_internal_only_and_allows_public() {
    let adapter = CountingOutboundAdapter {
        calls: AtomicUsize::new(0),
    };
    let ctx = AdapterContext {
        space_id: "space-demo".to_string(),
        adapter_id: "webhook-generic".to_string(),
        vault_secret_ref: Some("CHANNEL_OUTBOUND_BEARER_TOKEN".to_string()),
        allowed_egress_domains: vec!["hooks.example.com".to_string()],
        timeout_secs: 20,
    };

    let internal_dispatch = OutboundDispatch {
        adapter_id: "webhook-generic".to_string(),
        protocol: ChannelProtocol::PluginChannel,
        idempotency_key: "idem-internal-1".to_string(),
        conversation_key: "ext:conv:1".to_string(),
        reply_to_external_id: Some("ext-msg-0".to_string()),
        recipients: vec![ParticipantRef::new(
            "partner@external.example",
            None,
            ParticipantRole::To,
        )],
        subject: None,
        text_body: "Internal whisper: verify discount margin first.".to_string(),
        visibility: MessageVisibility::InternalOnly,
        attachments: Vec::new(),
        require_human_approval: true,
        metadata: json!({}),
    };

    let blocked = block_on_ready(dispatch_outbound_guarded(&adapter, &ctx, internal_dispatch));
    assert_eq!(blocked, Err(ChannelError::InternalVisibilityBlocked));
    assert_eq!(adapter.calls.load(Ordering::SeqCst), 0);

    let public_dispatch = OutboundDispatch {
        adapter_id: "webhook-generic".to_string(),
        protocol: ChannelProtocol::PluginChannel,
        idempotency_key: "idem-public-2".to_string(),
        conversation_key: "ext:conv:1".to_string(),
        reply_to_external_id: Some("ext-msg-0".to_string()),
        recipients: vec![ParticipantRef::new(
            "partner@external.example",
            None,
            ParticipantRole::To,
        )],
        subject: None,
        text_body: "Approved: we can ship on Wednesday.".to_string(),
        visibility: MessageVisibility::Public,
        attachments: Vec::new(),
        require_human_approval: true,
        metadata: json!({}),
    };

    let receipt = block_on_ready(dispatch_outbound_guarded(&adapter, &ctx, public_dispatch))
        .expect("public dispatch should succeed");
    assert_eq!(receipt.external_message_id, "ext-idem-public-2");
    assert_eq!(adapter.calls.load(Ordering::SeqCst), 1);
}

fn block_on_ready<F: std::future::Future>(fut: F) -> F::Output {
    use std::task::{Context, Poll, Waker};
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    let mut pinned = Box::pin(fut);
    match pinned.as_mut().poll(&mut cx) {
        Poll::Ready(val) => val,
        Poll::Pending => panic!("Sans-I/O mock future must resolve immediately"),
    }
}
