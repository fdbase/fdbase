//! Permanent T10 Red-Team Security Verification Lock:
//! Zero-plaintext secret persistence, CJK/JSON redaction boundaries, space/org isolation,
//! co-transactional PG17 rollback atomicity, and bounded secret-safe compaction.

use fdbase_platform::db::{DbPool, resolve_test_database_url};
use fdbase_platform::memory::{
    CompactionDecision, CompactionMessage, TokenBudget, UpsertMemoryInput, ensure_memory_schema,
    get_memory_in_tx, list_memories_in_tx, plan_compaction, redact_secrets, upsert_memory_in_tx,
};
use fdbase_proto::{ConversationId, OrgId, SpaceId};

struct SecretCorpus {
    openai_proj: String,
    openai_legacy: String,
    anthropic: String,
    aws_akia: String,
    aws_asia: String,
    ghp: String,
    github_pat: String,
    pem_rsa_body: &'static str,
    pem_ec_body: &'static str,
    pem_openssh_body: &'static str,
    pem_pkcs8_body: &'static str,
    jwt: String,
    pg_pass: &'static str,
    redis_pass: &'static str,
    mysql_pass: &'static str,
    bearer_raw: &'static str,
    payload: String,
}

fn build_secret_corpus() -> SecretCorpus {
    let openai_proj = concat!("sk-proj-", "RedTeamOpenAiProjKey1234567890abcdef");
    let openai_legacy = concat!("sk-", "RedTeamLegacyOpenAiKey0987654321ABCDEF");
    let anthropic = concat!("sk-ant-api03-", "RedTeamAnthropicSecret9876543210");
    let aws_akia = concat!("AKIA", "IOSFODNN7REDTEAM");
    let aws_asia = concat!("ASIA", "IOSFODNN7TEMPKEY");
    let ghp = concat!("ghp_", "RedTeamGitHubToken1234567890abcdef");
    let github_pat = concat!("github_pat_", "11REDTEAM_0123456789abcdefGHIJKL");
    let pem_rsa_body = "MIIEowIBAAKCAQEA7RedTeamRsaKeyMaterialLineOne123456";
    let pem_ec_body = "MHcCAQEEIRedTeamEcPrivateKeyMaterialLineOne654321";
    let pem_openssh_body = "b3BlbnNzaC1rZXktdjEAAAAARedTeamOpenSshKeyMaterial99";
    let pem_pkcs8_body = "MIIBVQIBADANBgkqhkiG9w0BAQEFAASRedTeamPkcs8KeyLine";
    let jwt = concat!(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
        "eyJzdWIiOiJyZWR0ZWFtX3VzZXIiLCJyb2xlIjoiYWRtaW4ifQ.",
        "RedTeamSignatureSegment1234567890_abcdef"
    );
    let pg_pass = "S3cr3t!P@ss";
    let redis_pass = "RedisPass99";
    let mysql_pass = "MySqlPwd123";
    let bearer_raw = "rt_bearer_token_0123456789_abcdefghijklmnop";

    let pem_rsa = format!(
        concat!(
            "-----BEGIN ",
            "RSA PRIVATE KEY-----\n{pem_rsa_body}\n-----END RSA PRIVATE KEY-----"
        ),
        pem_rsa_body = pem_rsa_body
    );
    let pem_ec = format!(
        concat!(
            "-----BEGIN ",
            "EC PRIVATE KEY-----\n{pem_ec_body}\n-----END EC PRIVATE KEY-----"
        ),
        pem_ec_body = pem_ec_body
    );
    let pem_openssh = format!(
        concat!(
            "-----BEGIN ",
            "OPENSSH PRIVATE KEY-----\n{pem_openssh_body}\n-----END OPENSSH PRIVATE KEY-----"
        ),
        pem_openssh_body = pem_openssh_body
    );
    let pem_pkcs8 = format!(
        concat!(
            "-----BEGIN ",
            "PRIVATE KEY-----\n{pem_pkcs8_body}\n-----END PRIVATE KEY-----"
        ),
        pem_pkcs8_body = pem_pkcs8_body
    );

    let payload = format!(
        concat!(
            "中文排查日志：密钥：{openai_proj}。\n",
            "JSON配置：{{\"api_key\":\"{openai_legacy}\",\"anthropic\":\"{anthropic}\"}}\n",
            "云凭据：主账号={aws_akia}，临时={aws_asia}；\n",
            "代码仓：{ghp} 和 {github_pat}\n",
            "{pem_rsa}\n",
            "{pem_ec}\n",
            "{pem_openssh}\n",
            "{pem_pkcs8}\n",
            "会话令牌：{jwt}\n",
            "数据库：postgres://admin:{pg_pass}@db.internal:5432/prod ",
            "redis://:{redis_pass}@10.0.0.2:6379/0 ",
            "mysql://root:{mysql_pass}@127.0.0.1/app\n",
            "请求头：Authorization: Bearer {bearer_raw}\n",
            "正常业务链接：https://docs.fdbase.internal/guide/memory?lang=zh ",
            "以及代码标识符 let bearer_header_count = 42; const akia_label = \"docs\";\n",
            "正常无密码连接：postgres://readonly@db.internal:5432/prod"
        ),
        openai_proj = openai_proj,
        openai_legacy = openai_legacy,
        anthropic = anthropic,
        aws_akia = aws_akia,
        aws_asia = aws_asia,
        ghp = ghp,
        github_pat = github_pat,
        pem_rsa = pem_rsa,
        pem_ec = pem_ec,
        pem_openssh = pem_openssh,
        pem_pkcs8 = pem_pkcs8,
        jwt = jwt,
        pg_pass = pg_pass,
        redis_pass = redis_pass,
        mysql_pass = mysql_pass,
        bearer_raw = bearer_raw,
    );

    SecretCorpus {
        openai_proj: openai_proj.to_string(),
        openai_legacy: openai_legacy.to_string(),
        anthropic: anthropic.to_string(),
        aws_akia: aws_akia.to_string(),
        aws_asia: aws_asia.to_string(),
        ghp: ghp.to_string(),
        github_pat: github_pat.to_string(),
        pem_rsa_body,
        pem_ec_body,
        pem_openssh_body,
        pem_pkcs8_body,
        jwt: jwt.to_string(),
        pg_pass,
        redis_pass,
        mysql_pass,
        bearer_raw,
        payload,
    }
}

impl SecretCorpus {
    fn all_secret_fragments(&self) -> Vec<&str> {
        vec![
            self.openai_proj.as_str(),
            self.openai_legacy.as_str(),
            self.anthropic.as_str(),
            self.aws_akia.as_str(),
            self.aws_asia.as_str(),
            self.ghp.as_str(),
            self.github_pat.as_str(),
            self.pem_rsa_body,
            self.pem_ec_body,
            self.pem_openssh_body,
            self.pem_pkcs8_body,
            self.jwt.as_str(),
            self.pg_pass,
            self.redis_pass,
            self.mysql_pass,
            self.bearer_raw,
        ]
    }
}

#[test]
fn secrets_redactor_catches_all_formats_and_cjk_json_boundaries() {
    let corpus = build_secret_corpus();
    let res = redact_secrets(&corpus.payload);

    assert!(
        res.redactions.len() >= 16,
        "expected at least 16 redactions across all credential classes, got {}",
        res.redactions.len()
    );

    for secret in corpus.all_secret_fragments() {
        assert!(
            !res.text.contains(secret),
            "plaintext secret fragment leaked after redaction: {secret}"
        );
    }

    // Verify surrounding CJK punctuation, JSON structure, benign URLs, and code stay intact.
    assert!(res.text.contains("密钥：[REDACTED:openai_api_key]。"));
    assert!(res.text.contains(
        "{\"api_key\":\"[REDACTED:openai_api_key]\",\"anthropic\":\"[REDACTED:anthropic_api_key]\"}"
    ));
    assert!(
        res.text
            .contains("postgres://admin:[REDACTED:db_password]@db.internal:5432/prod")
    );
    assert!(
        res.text
            .contains("redis://:[REDACTED:db_password]@10.0.0.2:6379/0")
    );
    assert!(
        res.text
            .contains("mysql://root:[REDACTED:db_password]@127.0.0.1/app")
    );
    assert!(
        res.text
            .contains("https://docs.fdbase.internal/guide/memory?lang=zh")
    );
    assert!(res.text.contains("let bearer_header_count = 42;"));
    assert!(
        res.text
            .contains("postgres://readonly@db.internal:5432/prod")
    );
}

#[tokio::test]
async fn pg17_memory_store_persists_zero_plaintext_secrets_and_isolates_spaces()
-> Result<(), Box<dyn std::error::Error>> {
    let Some(database_url) = resolve_test_database_url() else {
        return Ok(());
    };

    let db = DbPool::connect(&database_url, 4).await?;
    ensure_memory_schema(&db).await?;

    let corpus = build_secret_corpus();
    let org1 = OrgId::new();
    let org2 = OrgId::new();
    let space_a = SpaceId::new();
    let space_b = SpaceId::new();
    let conv_id = ConversationId::new();

    let mut tx = db.pool().begin().await?;
    let saved = upsert_memory_in_tx(
        &mut tx,
        &UpsertMemoryInput {
            org_id: org1,
            space_id: space_a,
            conversation_id: Some(conv_id),
            memory_kind: "redteam_secret_audit".to_string(),
            memory_key: "all_classes".to_string(),
            content: corpus.payload.clone(),
        },
    )
    .await?;
    assert!(saved.redaction_count >= 16);
    tx.commit().await?;

    // Inspect raw PostgreSQL columns directly via sqlx::query_scalar to prove zero plaintext on disk.
    let raw_content: String = sqlx::query_scalar(
        "SELECT content FROM agent_memories WHERE org_id = $1 AND space_id = $2 AND memory_kind = $3 AND memory_key = $4",
    )
    .bind(org1.as_uuid())
    .bind(space_a.as_uuid())
    .bind("redteam_secret_audit")
    .bind("all_classes")
    .fetch_one(db.pool())
    .await?;

    let raw_redaction_count: i32 = sqlx::query_scalar(
        "SELECT redaction_count FROM agent_memories WHERE org_id = $1 AND space_id = $2 AND memory_kind = $3 AND memory_key = $4",
    )
    .bind(org1.as_uuid())
    .bind(space_a.as_uuid())
    .bind("redteam_secret_audit")
    .bind("all_classes")
    .fetch_one(db.pool())
    .await?;

    assert!(raw_redaction_count >= 16);
    for secret in corpus.all_secret_fragments() {
        assert!(
            !raw_content.contains(secret),
            "PostgreSQL agent_memories.content leaked plaintext secret: {secret}"
        );
    }

    // Verify strict isolation across Space B (same Org 1) and Org 2 (same Space A ID).
    let mut iso_tx = db.pool().begin().await?;
    let space_a_list = list_memories_in_tx(&mut iso_tx, org1, space_a, 20).await?;
    let space_b_list = list_memories_in_tx(&mut iso_tx, org1, space_b, 20).await?;
    let org2_list = list_memories_in_tx(&mut iso_tx, org2, space_a, 20).await?;

    assert_eq!(space_a_list.len(), 1);
    assert!(
        space_b_list.is_empty(),
        "Space B must not see Space A memories"
    );
    assert!(org2_list.is_empty(), "Org 2 must not see Org 1 memories");

    assert!(
        get_memory_in_tx(
            &mut iso_tx,
            org1,
            space_b,
            "redteam_secret_audit",
            "all_classes"
        )
        .await?
        .is_none(),
        "get_memory_in_tx leaked across spaces"
    );
    assert!(
        get_memory_in_tx(
            &mut iso_tx,
            org2,
            space_a,
            "redteam_secret_audit",
            "all_classes"
        )
        .await?
        .is_none(),
        "get_memory_in_tx leaked across orgs"
    );
    iso_tx.commit().await?;

    // Clean up test rows.
    sqlx::query("DELETE FROM agent_memories WHERE org_id = $1 OR org_id = $2")
        .bind(org1.as_uuid())
        .bind(org2.as_uuid())
        .execute(db.pool())
        .await?;

    Ok(())
}

#[tokio::test]
async fn pg17_memory_write_rolls_back_atomically_with_outer_transaction()
-> Result<(), Box<dyn std::error::Error>> {
    let Some(database_url) = resolve_test_database_url() else {
        return Ok(());
    };

    let db = DbPool::connect(&database_url, 4).await?;
    ensure_memory_schema(&db).await?;

    let org_id = OrgId::new();
    let space_id = SpaceId::new();

    let mut tx = db.pool().begin().await?;
    let inserted = upsert_memory_in_tx(
        &mut tx,
        &UpsertMemoryInput {
            org_id,
            space_id,
            conversation_id: None,
            memory_kind: "redteam_tx".to_string(),
            memory_key: "atomic_rollback".to_string(),
            content: "Must roll back atomically with outer transaction.".to_string(),
        },
    )
    .await?;

    let in_tx =
        get_memory_in_tx(&mut tx, org_id, space_id, "redteam_tx", "atomic_rollback").await?;
    assert_eq!(
        in_tx.map(|r| r.id),
        Some(inserted.id),
        "memory must be visible inside the active transaction before rollback"
    );

    tx.rollback().await?;

    let mut verify_tx = db.pool().begin().await?;
    let after_rollback = get_memory_in_tx(
        &mut verify_tx,
        org_id,
        space_id,
        "redteam_tx",
        "atomic_rollback",
    )
    .await?;
    assert!(
        after_rollback.is_none(),
        "rolled-back memory leaked into PostgreSQL outside outer transaction"
    );
    let listed = list_memories_in_tx(&mut verify_tx, org_id, space_id, 20).await?;
    assert!(listed.is_empty());
    verify_tx.commit().await?;

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agent_memories WHERE org_id = $1")
        .bind(org_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    assert_eq!(count, 0);

    Ok(())
}

#[test]
fn compaction_summary_redacts_secrets_and_respects_budget_without_loop() {
    let corpus = build_secret_corpus();

    let mut messages = Vec::with_capacity(25);
    for idx in 0..25usize {
        let role = if idx % 2 == 0 { "user" } else { "assistant" };
        let content = match idx % 5 {
            0 => format!(
                "第{idx}轮讨论：请记录配置 密钥：{} 与数据库连接 postgres://admin:{}@db.internal:5432/prod {}",
                corpus.openai_proj,
                corpus.pg_pass,
                "中文业务上下文说明 ".repeat(12)
            ),
            1 => format!(
                "Turn {idx} reply: noted Anthropic {} and AWS {} {}",
                corpus.anthropic,
                corpus.aws_akia,
                "detailed architectural response ".repeat(12)
            ),
            2 => format!(
                "第{idx}轮：GitHub token {} and JWT {} {}",
                corpus.ghp,
                corpus.jwt,
                "多租户隔离审计记录 ".repeat(12)
            ),
            3 => format!(
                "Turn {idx}: Authorization: Bearer {} and redis://:{}@10.0.0.2:6379/0 {}",
                corpus.bearer_raw,
                corpus.redis_pass,
                "follow-up verification notes ".repeat(12)
            ),
            _ => format!(
                "第{idx}轮普通讨论：这是正常的中文与 English 混合对话内容 {}",
                "业务需求与验收标准 ".repeat(10)
            ),
        };
        messages.push(CompactionMessage {
            role: role.to_string(),
            content,
        });
    }

    let budget = TokenBudget {
        max_context_tokens: 600,
        reserve_reply_tokens: 120,
        min_recent_messages: 4,
    };

    let decision = plan_compaction(None, &messages, &budget);
    match decision {
        CompactionDecision::CompactPrefix {
            compacted_count,
            kept_messages,
            summary_text,
            summary_tokens,
            kept_tokens,
            redaction_count,
        } => {
            assert!(compacted_count >= 1);
            assert!(kept_messages.len() >= budget.min_recent_messages);
            assert_eq!(compacted_count + kept_messages.len(), messages.len());
            assert!(redaction_count > 0);
            assert!(!summary_text.is_empty());
            assert!(
                summary_tokens + kept_tokens
                    <= budget.max_context_tokens - budget.reserve_reply_tokens,
                "compacted summary + kept messages exceeded available budget"
            );

            for secret in [
                corpus.openai_proj.as_str(),
                corpus.pg_pass,
                corpus.anthropic.as_str(),
                corpus.aws_akia.as_str(),
                corpus.ghp.as_str(),
                corpus.jwt.as_str(),
                corpus.bearer_raw,
                corpus.redis_pass,
            ] {
                assert!(
                    !summary_text.contains(secret),
                    "compaction summary leaked plaintext secret: {secret}"
                );
            }
        }
        CompactionDecision::KeepAll { .. } => {
            panic!("expected CompactPrefix for 25 long messages exceeding 480-token budget");
        }
    }

    // Extreme single oversized message (> max_context_tokens) must terminate deterministically.
    let oversized = CompactionMessage {
        role: "user".to_string(),
        content: format!(
            "单条超大消息包含凭据 {} {}",
            corpus.openai_proj,
            "超长文本段落测试 ".repeat(3_000)
        ),
    };
    let tight_budget_keep_one = TokenBudget {
        max_context_tokens: 256,
        reserve_reply_tokens: 64,
        min_recent_messages: 1,
    };
    let d1 = plan_compaction(
        None,
        std::slice::from_ref(&oversized),
        &tight_budget_keep_one,
    );
    assert!(matches!(d1, CompactionDecision::KeepAll { total_tokens } if total_tokens > 192));

    let tight_budget_allow_zero = TokenBudget {
        max_context_tokens: 256,
        reserve_reply_tokens: 64,
        min_recent_messages: 0,
    };
    let d2 = plan_compaction(None, &[oversized], &tight_budget_allow_zero);
    match d2 {
        CompactionDecision::CompactPrefix {
            compacted_count,
            kept_messages,
            summary_text,
            summary_tokens,
            redaction_count,
            ..
        } => {
            assert_eq!(compacted_count, 1);
            assert!(kept_messages.is_empty());
            assert!(summary_tokens <= 192);
            assert!(redaction_count >= 1);
            assert!(!summary_text.contains(&corpus.openai_proj));
        }
        CompactionDecision::KeepAll { .. } => {
            panic!("expected CompactPrefix when min_recent_messages = 0");
        }
    }
}
