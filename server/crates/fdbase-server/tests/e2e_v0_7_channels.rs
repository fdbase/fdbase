//! Real end-to-end verification suite for the 3 pure-Rust channel sidecars (`e2e_v0_7_channels`):
//! `channel-feishu`, `channel-wecom`, and `channel-email`.
//!
//! Covers:
//! 1. Live Wire v2 Reverse-WS connection of real `channel-feishu` and `channel-wecom` binaries to
//!    in-process live Axum `fdbase-server` + local mock Feishu/WeCom outbound HTTP server:
//!    encrypted/signed inbound events -> routed outbound replies -> HITL approval cards -> signed
//!    card approval callbacks -> L1 approval resolution closed loop.
//! 2. Live Wire v2 Reverse-WS connection of real `channel-email` binary + local Tokio loopback
//!    mock IMAP & SMTP servers: `email_fetch_inbox`, `In-Reply-To`/`References` thread merge,
//!    streaming SHA-256 CAS attachment archival without Base64 bloat, archive search, and outbound
//!    SMTP threaded reply via Wire v2.
//! 3. Red-team callback security tests against BOTH live `channel-feishu` and `channel-wecom`
//!    routes over Wire v2: forged signature, expired timestamp (`-600s`), replayed nonce, and
//!    `> 32B` callback token all rejected 100% with HTTP `401`/`403`.

mod common;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::State as AxumState;
use axum::http::{Method, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::Utc;
use common::{PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json};
use fdbase_ext::{
    WireChannelOutboundParams, WireHttpInvokeParams, WireHttpInvokeResult, WirePluginInfo,
};
use fdbase_mod_channels::sign_card_callback;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::auth::{CreateApiTokenRequest, CreatedApiTokenResponse};
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::{
    ApprovalDecision, ApprovalRiskLevel, ApprovalStatus, ChannelCardStatus, ChannelProviderKind,
};
use fdbase_server::build_router;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use uuid::Uuid;

fn default_plugins_target_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../plugins/target/debug")
}

// ============================================================================
// Pure-Rust FIPS 180-4 (SHA-1 / SHA-256) & FIPS 197 (AES-256-CBC) test helpers
// ============================================================================

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(char::from(HEX[(b >> 4) as usize]));
        out.push(char::from(HEX[(b & 0x0f) as usize]));
    }
    out
}

fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (idx, word) in h.iter().enumerate() {
        out[idx * 4..idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn sha256_hex(input: &[u8]) -> String {
    hex_encode(&sha256_bytes(input))
}

fn sha1_hex(input: &[u8]) -> String {
    let mut h: [u32; 5] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdcu32),
                _ => (b ^ c ^ d, 0xca62c1d6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (idx, word) in h.iter().enumerate() {
        out[idx * 4..idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    hex_encode(&out)
}

const AES_SBOX: [u8; 256] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

fn gf_xtime(x: u8) -> u8 {
    (x << 1) ^ if (x & 0x80) != 0 { 0x1b } else { 0x00 }
}

fn aes256_expand_key(key: &[u8; 32]) -> [[u8; 16]; 15] {
    const RCON: [u8; 8] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];
    let mut words = [[0u8; 4]; 60];
    for i in 0..8 {
        words[i].copy_from_slice(&key[i * 4..i * 4 + 4]);
    }
    for i in 8..60 {
        let mut temp = words[i - 1];
        if i % 8 == 0 {
            temp = [
                AES_SBOX[usize::from(temp[1])] ^ RCON[(i / 8) - 1],
                AES_SBOX[usize::from(temp[2])],
                AES_SBOX[usize::from(temp[3])],
                AES_SBOX[usize::from(temp[0])],
            ];
        } else if i % 8 == 4 {
            temp = [
                AES_SBOX[usize::from(temp[0])],
                AES_SBOX[usize::from(temp[1])],
                AES_SBOX[usize::from(temp[2])],
                AES_SBOX[usize::from(temp[3])],
            ];
        }
        for j in 0..4 {
            words[i][j] = words[i - 8][j] ^ temp[j];
        }
    }

    let mut round_keys = [[0u8; 16]; 15];
    for r in 0..15 {
        for c in 0..4 {
            round_keys[r][c * 4..c * 4 + 4].copy_from_slice(&words[r * 4 + c]);
        }
    }
    round_keys
}

fn aes256_encrypt_block(round_keys: &[[u8; 16]; 15], block: [u8; 16]) -> [u8; 16] {
    let mut state = block;
    for i in 0..16 {
        state[i] ^= round_keys[0][i];
    }

    for rk in &round_keys[1..14] {
        // SubBytes
        for b in &mut state {
            *b = AES_SBOX[usize::from(*b)];
        }
        // ShiftRows (column-major layout)
        let s = state;
        state = [
            s[0], s[5], s[10], s[15], s[4], s[9], s[14], s[3], s[8], s[13], s[2], s[7], s[12],
            s[1], s[6], s[11],
        ];
        // MixColumns
        for col in 0..4 {
            let i = col * 4;
            let [a0, a1, a2, a3] = [state[i], state[i + 1], state[i + 2], state[i + 3]];
            let t = a0 ^ a1 ^ a2 ^ a3;
            state[i] ^= t ^ gf_xtime(a0 ^ a1);
            state[i + 1] ^= t ^ gf_xtime(a1 ^ a2);
            state[i + 2] ^= t ^ gf_xtime(a2 ^ a3);
            state[i + 3] ^= t ^ gf_xtime(a3 ^ a0);
        }
        // AddRoundKey
        for i in 0..16 {
            state[i] ^= rk[i];
        }
    }

    // Final round (no MixColumns)
    for b in &mut state {
        *b = AES_SBOX[usize::from(*b)];
    }
    let s = state;
    state = [
        s[0], s[5], s[10], s[15], s[4], s[9], s[14], s[3], s[8], s[13], s[2], s[7], s[12], s[1],
        s[6], s[11],
    ];
    for i in 0..16 {
        state[i] ^= round_keys[14][i];
    }
    state
}

fn aes256_cbc_encrypt_blocks(
    key: &[u8; 32],
    iv: &[u8; 16],
    padded_plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    if padded_plaintext.is_empty() || padded_plaintext.len() % 16 != 0 {
        return Err("CBC input must be a non-empty multiple of 16 bytes".to_string());
    }
    let round_keys = aes256_expand_key(key);
    let mut prev = *iv;
    let mut out = Vec::with_capacity(padded_plaintext.len());
    for chunk in padded_plaintext.chunks_exact(16) {
        let mut xored = [0u8; 16];
        for i in 0..16 {
            xored[i] = chunk[i] ^ prev[i];
        }
        let ct = aes256_encrypt_block(&round_keys, xored);
        out.extend_from_slice(&ct);
        prev = ct;
    }
    Ok(out)
}

fn feishu_encrypt_and_sign(
    encrypt_key: &str,
    timestamp: &str,
    nonce: &str,
    plaintext_json: &Value,
) -> Result<(String, HashMap<String, String>), Box<dyn std::error::Error>> {
    let plaintext = serde_json::to_vec(plaintext_json)?;
    let pad_len = 16 - (plaintext.len() % 16);
    let mut buf = Vec::with_capacity(plaintext.len() + pad_len);
    buf.extend_from_slice(&plaintext);
    buf.resize(plaintext.len() + pad_len, u8::try_from(pad_len)?);

    let key = sha256_bytes(encrypt_key.as_bytes());
    let iv = *Uuid::new_v4().as_bytes();
    let ciphertext = aes256_cbc_encrypt_blocks(&key, &iv, &buf)?;

    let mut combined = Vec::with_capacity(16 + ciphertext.len());
    combined.extend_from_slice(&iv);
    combined.extend_from_slice(&ciphertext);
    let cipher_b64 = BASE64_STANDARD.encode(&combined);
    let body = serde_json::to_string(&json!({ "encrypt": cipher_b64 }))?;

    let mut sig_input = Vec::new();
    sig_input.extend_from_slice(timestamp.as_bytes());
    sig_input.extend_from_slice(nonce.as_bytes());
    sig_input.extend_from_slice(encrypt_key.as_bytes());
    sig_input.extend_from_slice(body.as_bytes());
    let signature = sha256_hex(&sig_input);

    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    headers.insert(
        "X-Lark-Request-Timestamp".to_string(),
        timestamp.to_string(),
    );
    headers.insert("X-Lark-Request-Nonce".to_string(), nonce.to_string());
    headers.insert("X-Lark-Signature".to_string(), signature);
    Ok((body, headers))
}

fn wecom_sign(token: &str, timestamp: &str, nonce: &str, encrypt: &str) -> String {
    let mut parts = [token, timestamp, nonce, encrypt];
    parts.sort_unstable();
    let mut joined = String::new();
    for part in parts {
        joined.push_str(part);
    }
    sha1_hex(joined.as_bytes())
}

fn wecom_encrypt_payload(
    corp_id: &str,
    encoding_aes_key: &str,
    plaintext: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    let padded_b64 = format!("{encoding_aes_key}=");
    let decoded = BASE64_STANDARD.decode(padded_b64.as_bytes())?;
    let key: [u8; 32] = decoded
        .as_slice()
        .try_into()
        .map_err(|_| "decoded WeCom AES key must be 32 bytes")?;
    let iv: [u8; 16] = decoded[..16]
        .try_into()
        .map_err(|_| "decoded WeCom IV must be 16 bytes")?;

    let msg_bytes = plaintext.as_bytes();
    let msg_len = u32::try_from(msg_bytes.len())?;
    let corp_bytes = corp_id.as_bytes();
    let random_prefix = *Uuid::new_v4().as_bytes();

    let unpadded_len = 16 + 4 + msg_bytes.len() + corp_bytes.len();
    let pad_len = 32 - (unpadded_len % 32);
    let pad_byte = u8::try_from(pad_len)?;

    let mut buf = Vec::with_capacity(unpadded_len + pad_len);
    buf.extend_from_slice(&random_prefix);
    buf.extend_from_slice(&msg_len.to_be_bytes());
    buf.extend_from_slice(msg_bytes);
    buf.extend_from_slice(corp_bytes);
    buf.resize(unpadded_len + pad_len, pad_byte);

    let ciphertext = aes256_cbc_encrypt_blocks(&key, &iv, &buf)?;
    Ok(BASE64_STANDARD.encode(&ciphertext))
}

fn wecom_build_signed_xml(
    corp_id: &str,
    token: &str,
    encoding_aes_key: &str,
    timestamp: &str,
    nonce: &str,
    inner_xml: &str,
) -> Result<(String, HashMap<String, String>), Box<dyn std::error::Error>> {
    let encrypt = wecom_encrypt_payload(corp_id, encoding_aes_key, inner_xml)?;
    let sig = wecom_sign(token, timestamp, nonce, &encrypt);
    let body = format!(
        "<xml><ToUserName><![CDATA[{corp_id}]]></ToUserName><Encrypt><![CDATA[{encrypt}]]></Encrypt></xml>"
    );
    let mut query = HashMap::new();
    query.insert("msg_signature".to_string(), sig);
    query.insert("timestamp".to_string(), timestamp.to_string());
    query.insert("nonce".to_string(), nonce.to_string());
    Ok((body, query))
}

// ============================================================================
// Process, temp dir, plugin registration, and HTTP invocation helpers
// ============================================================================

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, std::io::Error> {
        let dir = std::env::temp_dir().join(format!("fdbase-t44-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct SidecarGuard {
    child: Option<tokio::process::Child>,
    stdout_buf: Arc<Mutex<String>>,
    stderr_buf: Arc<Mutex<String>>,
}

impl SidecarGuard {
    fn spawn(bin: &Path, envs: &[(&str, &str)]) -> Result<Self, Box<dyn std::error::Error>> {
        let mut cmd = tokio::process::Command::new(bin);
        for &(k, v) in envs {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn()?;
        let stdout_buf = Arc::new(Mutex::new(String::new()));
        let stderr_buf = Arc::new(Mutex::new(String::new()));

        if let Some(mut stdout) = child.stdout.take() {
            let buf = Arc::clone(&stdout_buf);
            tokio::spawn(async move {
                let mut tmp = Vec::new();
                let _ = stdout.read_to_end(&mut tmp).await;
                let mut guard = buf.lock().await;
                guard.push_str(&String::from_utf8_lossy(&tmp));
            });
        }
        if let Some(mut stderr) = child.stderr.take() {
            let buf = Arc::clone(&stderr_buf);
            tokio::spawn(async move {
                let mut tmp = Vec::new();
                let _ = stderr.read_to_end(&mut tmp).await;
                let mut guard = buf.lock().await;
                guard.push_str(&String::from_utf8_lossy(&tmp));
            });
        }

        Ok(Self {
            child: Some(child),
            stdout_buf,
            stderr_buf,
        })
    }

    fn try_wait(&mut self) -> Result<Option<std::process::ExitStatus>, std::io::Error> {
        match self.child.as_mut() {
            Some(c) => c.try_wait(),
            None => Ok(None),
        }
    }

    async fn logs(&self) -> (String, String) {
        let out = self.stdout_buf.lock().await.clone();
        let err = self.stderr_buf.lock().await.clone();
        (out, err)
    }

    async fn kill_and_wait(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        Ok(())
    }
}

impl Drop for SidecarGuard {
    fn drop(&mut self) {
        if let Some(ref mut child) = self.child {
            let _ = child.start_kill();
        }
    }
}

fn require_sidecar_e2e() -> bool {
    std::env::var("REQUIRE_SIDECAR_E2E").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

fn resolve_plugin_bin(name: &str) -> Result<Option<PathBuf>, Box<dyn std::error::Error>> {
    let dir = std::env::var("FDBASE_PLUGINS_BIN_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_plugins_target_dir);
    let path = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
    if !path.is_file() {
        if require_sidecar_e2e() {
            return Err(format!(
                "REQUIRE_SIDECAR_E2E is set, but compiled pure-Rust plugin binary '{name}' was not found at '{}'",
                path.display()
            )
            .into());
        }
        eprintln!(
            "skipping sidecar channel E2E: plugin binary '{name}' not found at '{}' (set REQUIRE_SIDECAR_E2E=1 to fail closed)",
            path.display()
        );
        return Ok(None);
    }
    Ok(Some(path))
}

async fn wait_for_plugin_registered(
    app: &Router,
    token: &str,
    plugin_id: &str,
    expected_tools: &[&str],
    guard: &mut SidecarGuard,
) -> Result<WirePluginInfo, Box<dyn std::error::Error>> {
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        let plugins: Vec<WirePluginInfo> = send_json::<(), _>(
            app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(token),
            None,
            StatusCode::OK,
        )
        .await?;
        if let Some(info) = plugins.into_iter().find(|p| p.plugin_id == plugin_id)
            && expected_tools
                .iter()
                .all(|t| info.tools.iter().any(|x| x == t))
        {
            return Ok(info);
        }
        if let Some(status) = guard.try_wait()? {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let (out, err) = guard.logs().await;
            return Err(format!(
                "sidecar '{plugin_id}' exited early ({status}) before registering.\nstdout:\n{out}\nstderr:\n{err}"
            )
            .into());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let (out, err) = guard.logs().await;
    Err(format!(
        "timed out waiting for '{plugin_id}' with tools {expected_tools:?}.\nstdout:\n{out}\nstderr:\n{err}"
    )
    .into())
}

async fn wait_for_plugin_unregistered(
    app: &Router,
    token: &str,
    plugin_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let plugins: Vec<WirePluginInfo> = send_json::<(), _>(
            app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(token),
            None,
            StatusCode::OK,
        )
        .await?;
        if !plugins.iter().any(|p| p.plugin_id == plugin_id) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(format!("plugin '{plugin_id}' remained registered after shutdown").into())
}

async fn invoke_plugin_http(
    client: &reqwest::Client,
    addr: std::net::SocketAddr,
    token: &str,
    plugin_id: &str,
    req: WireHttpInvokeParams,
) -> Result<WireHttpInvokeResult, Box<dyn std::error::Error>> {
    let resp = client
        .post(format!("http://{addr}/api/v1/ext/plugins/{plugin_id}/http"))
        .bearer_auth(token)
        .json(&req)
        .send()
        .await?;
    let status = resp.status();
    let bytes = resp.bytes().await?;
    if status != reqwest::StatusCode::OK {
        return Err(format!(
            "host plugin HTTP proxy for '{plugin_id}' returned {status}: {}",
            String::from_utf8_lossy(&bytes)
        )
        .into());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

// ============================================================================
// Mock Feishu + WeCom Outbound HTTP API Server
// ============================================================================

#[derive(Debug, Clone)]
struct CapturedOutbound {
    provider: String,
    path: String,
    body: Value,
}

#[derive(Clone, Default)]
struct MockChannelApiState {
    outbound: Arc<Mutex<Vec<CapturedOutbound>>>,
}

async fn start_mock_feishu_wecom_server() -> Result<
    (
        std::net::SocketAddr,
        MockChannelApiState,
        tokio::task::JoinHandle<()>,
    ),
    Box<dyn std::error::Error>,
> {
    let state = MockChannelApiState::default();
    let router = Router::new()
        .route(
            "/open-apis/auth/v3/tenant_access_token/internal",
            post(|| async {
                Json(json!({
                    "code": 0,
                    "msg": "ok",
                    "tenant_access_token": "t-mock-feishu-token-001",
                    "expire": 7200
                }))
            }),
        )
        .route(
            "/open-apis/im/v1/messages",
            post(
                |AxumState(st): AxumState<MockChannelApiState>, Json(body): Json<Value>| async move {
                    let msg_id = format!("om_feishu_{}", Uuid::new_v4().simple());
                    st.outbound.lock().await.push(CapturedOutbound {
                        provider: "feishu".to_string(),
                        path: "/open-apis/im/v1/messages".to_string(),
                        body,
                    });
                    Json(json!({
                        "code": 0,
                        "msg": "ok",
                        "data": { "message_id": msg_id }
                    }))
                },
            ),
        )
        .route(
            "/open-apis/im/v1/messages/{reply_id}/reply",
            post(
                |AxumState(st): AxumState<MockChannelApiState>, Json(body): Json<Value>| async move {
                    let msg_id = format!("om_feishu_reply_{}", Uuid::new_v4().simple());
                    st.outbound.lock().await.push(CapturedOutbound {
                        provider: "feishu".to_string(),
                        path: "/open-apis/im/v1/messages/reply".to_string(),
                        body,
                    });
                    Json(json!({
                        "code": 0,
                        "msg": "ok",
                        "data": { "message_id": msg_id }
                    }))
                },
            ),
        )
        .route(
            "/cgi-bin/gettoken",
            get(|| async {
                Json(json!({
                    "errcode": 0,
                    "errmsg": "ok",
                    "access_token": "wecom-mock-token-001",
                    "expires_in": 7200
                }))
            }),
        )
        .route(
            "/cgi-bin/message/send",
            post(
                |AxumState(st): AxumState<MockChannelApiState>, Json(body): Json<Value>| async move {
                    let msg_id = format!("wecom_msg_{}", Uuid::new_v4().simple());
                    st.outbound.lock().await.push(CapturedOutbound {
                        provider: "wecom".to_string(),
                        path: "/cgi-bin/message/send".to_string(),
                        body,
                    });
                    Json(json!({
                        "errcode": 0,
                        "errmsg": "ok",
                        "msgid": msg_id
                    }))
                },
            ),
        )
        .route(
            "/cgi-bin/appchat/send",
            post(
                |AxumState(st): AxumState<MockChannelApiState>, Json(body): Json<Value>| async move {
                    let msg_id = format!("wecom_chat_{}", Uuid::new_v4().simple());
                    st.outbound.lock().await.push(CapturedOutbound {
                        provider: "wecom".to_string(),
                        path: "/cgi-bin/appchat/send".to_string(),
                        body,
                    });
                    Json(json!({
                        "errcode": 0,
                        "errmsg": "ok",
                        "msgid": msg_id
                    }))
                },
            ),
        )
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((addr, state, task))
}

// ============================================================================
// Mock Loopback IMAP & SMTP TCP Servers
// ============================================================================

async fn start_mock_imap_server(
    messages: Vec<Vec<u8>>,
) -> Result<(u16, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let messages = Arc::new(messages);

    let handle = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let msgs = Arc::clone(&messages);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream);
                if reader
                    .get_mut()
                    .write_all(b"* OK FDBase Mock IMAP4rev1 Ready\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let trimmed = line.trim();
                    let mut parts = trimmed.splitn(3, ' ');
                    let tag = parts.next().unwrap_or("A0");
                    let cmd = parts.next().unwrap_or("").to_ascii_uppercase();

                    match cmd.as_str() {
                        "LOGIN" => {
                            let _ = reader
                                .get_mut()
                                .write_all(format!("{tag} OK LOGIN completed\r\n").as_bytes())
                                .await;
                        }
                        "SELECT" => {
                            let resp = format!(
                                "* {} EXISTS\r\n{tag} OK [READ-WRITE] SELECT completed\r\n",
                                msgs.len()
                            );
                            let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                        }
                        "FETCH" => {
                            for (idx, raw) in msgs.iter().enumerate() {
                                let seq = idx + 1;
                                let header = format!("* {seq} FETCH (RFC822 {{{}}}\r\n", raw.len());
                                if reader.get_mut().write_all(header.as_bytes()).await.is_err() {
                                    return;
                                }
                                if reader.get_mut().write_all(raw).await.is_err() {
                                    return;
                                }
                                if reader.get_mut().write_all(b")\r\n").await.is_err() {
                                    return;
                                }
                            }
                            let _ = reader
                                .get_mut()
                                .write_all(format!("{tag} OK FETCH completed\r\n").as_bytes())
                                .await;
                        }
                        "LOGOUT" => {
                            let _ = reader
                                .get_mut()
                                .write_all(
                                    format!("* BYE Mock IMAP\r\n{tag} OK LOGOUT completed\r\n")
                                        .as_bytes(),
                                )
                                .await;
                            break;
                        }
                        _ => {
                            let _ = reader
                                .get_mut()
                                .write_all(format!("{tag} BAD unknown command\r\n").as_bytes())
                                .await;
                        }
                    }
                }
            });
        }
    });

    Ok((port, handle))
}

#[derive(Debug, Clone)]
struct CapturedSmtpMessage {
    mail_from: String,
    rcpt_to: Vec<String>,
    raw_data: String,
}

async fn start_mock_smtp_server() -> Result<
    (
        u16,
        Arc<Mutex<Vec<CapturedSmtpMessage>>>,
        tokio::task::JoinHandle<()>,
    ),
    Box<dyn std::error::Error>,
> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let captured = Arc::new(Mutex::new(Vec::<CapturedSmtpMessage>::new()));
    let captured_ref = Arc::clone(&captured);

    let handle = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let store = Arc::clone(&captured_ref);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream);
                if reader
                    .get_mut()
                    .write_all(b"220 mock.smtp.local ESMTP Ready\r\n")
                    .await
                    .is_err()
                {
                    return;
                }

                let mut mail_from = String::new();
                let mut rcpt_to = Vec::new();
                let mut line = String::new();

                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let trimmed = line.trim_end_matches(['\r', '\n']);
                    let upper = trimmed.to_ascii_uppercase();

                    if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                        let _ = reader
                            .get_mut()
                            .write_all(b"250-mock.smtp.local\r\n250 AUTH PLAIN\r\n")
                            .await;
                    } else if upper.starts_with("AUTH PLAIN") {
                        let _ = reader
                            .get_mut()
                            .write_all(b"235 2.7.0 Authentication successful\r\n")
                            .await;
                    } else if upper.starts_with("MAIL FROM:") {
                        mail_from = trimmed["MAIL FROM:".len()..].trim().to_string();
                        rcpt_to.clear();
                        let _ = reader.get_mut().write_all(b"250 2.1.0 OK\r\n").await;
                    } else if upper.starts_with("RCPT TO:") {
                        rcpt_to.push(trimmed["RCPT TO:".len()..].trim().to_string());
                        let _ = reader.get_mut().write_all(b"250 2.1.5 OK\r\n").await;
                    } else if upper == "DATA" {
                        let _ = reader
                            .get_mut()
                            .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                            .await;
                        let mut data_buf = String::new();
                        loop {
                            let mut dline = String::new();
                            match reader.read_line(&mut dline).await {
                                Ok(0) | Err(_) => break,
                                Ok(_) => {}
                            }
                            if dline == ".\r\n" || dline == ".\n" {
                                break;
                            }
                            if let Some(unstuffed) = dline.strip_prefix("..") {
                                data_buf.push('.');
                                data_buf.push_str(unstuffed);
                            } else {
                                data_buf.push_str(&dline);
                            }
                        }
                        store.lock().await.push(CapturedSmtpMessage {
                            mail_from: mail_from.clone(),
                            rcpt_to: rcpt_to.clone(),
                            raw_data: data_buf,
                        });
                        let _ = reader
                            .get_mut()
                            .write_all(b"250 2.0.0 Queued as mock-smtp-001\r\n")
                            .await;
                    } else if upper == "QUIT" {
                        let _ = reader.get_mut().write_all(b"221 2.0.0 Bye\r\n").await;
                        break;
                    } else {
                        let _ = reader.get_mut().write_all(b"250 OK\r\n").await;
                    }
                }
            });
        }
    });

    Ok((port, captured, handle))
}

// ============================================================================
// Test 1: Feishu + WeCom live Wire v2 Reverse-WS & Card HITL approval loop
// ============================================================================

#[tokio::test]
async fn e2e_v0_7_feishu_and_wecom_live_wire_v2_and_card_hitl()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let Some(feishu_bin) = resolve_plugin_bin("channel-feishu")? else {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Ok(());
    };
    let Some(wecom_bin) = resolve_plugin_bin("channel-wecom")? else {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "t44-fw").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "T44 Channel Sidecar PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (mock_api_addr, mock_api_state, mock_api_task) = start_mock_feishu_wecom_server().await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server_addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    // Feishu credentials
    let feishu_encrypt_key = "feishu-t44-encrypt-key-2026";
    let feishu_ver_token = "feishu-t44-ver-token";
    let feishu_wire_url = format!("ws://{server_addr}/api/v1/ext/wire/ws?plugin_id=channel-feishu");
    let feishu_api_base = format!("http://{mock_api_addr}/open-apis");

    let mut feishu_guard = SidecarGuard::spawn(
        &feishu_bin,
        &[
            ("FDBASE_WIRE_URL", &feishu_wire_url),
            ("FDBASE_PLUGIN_TOKEN", &rw_pat.token),
            ("FDBASE_PLUGIN_ID", "channel-feishu"),
            ("FEISHU_APP_ID", "cli_t44_mock_app"),
            ("FEISHU_APP_SECRET", "sec_t44_mock_secret"),
            ("FEISHU_ENCRYPT_KEY", feishu_encrypt_key),
            ("FEISHU_VERIFICATION_TOKEN", feishu_ver_token),
            ("FEISHU_API_BASE", &feishu_api_base),
        ],
    )?;

    // WeCom credentials (43-char Base64 EncodingAESKey decoding to 32 bytes)
    let wecom_corp_id = "ww_t44_corp_001";
    let wecom_token = "wecom_t44_token_2026";
    let wecom_aes_key = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY";
    let wecom_wire_url = format!("ws://{server_addr}/api/v1/ext/wire/ws?plugin_id=channel-wecom");
    let wecom_api_base = format!("http://{mock_api_addr}");

    let mut wecom_guard = SidecarGuard::spawn(
        &wecom_bin,
        &[
            ("FDBASE_WIRE_URL", &wecom_wire_url),
            ("FDBASE_PLUGIN_TOKEN", &rw_pat.token),
            ("FDBASE_PLUGIN_ID", "channel-wecom"),
            ("WECOM_CORP_ID", wecom_corp_id),
            ("WECOM_TOKEN", wecom_token),
            ("WECOM_ENCODING_AES_KEY", wecom_aes_key),
            ("WECOM_API_BASE", &wecom_api_base),
            ("WECOM_APP_SECRET", "wecom_mock_app_secret"),
            ("WECOM_AGENT_ID", "1000042"),
        ],
    )?;

    wait_for_plugin_registered(
        &app,
        &owner.token,
        "channel-feishu",
        &["feishu_send_card"],
        &mut feishu_guard,
    )
    .await?;
    wait_for_plugin_registered(
        &app,
        &owner.token,
        "channel-wecom",
        &["wecom_send_approval_card"],
        &mut wecom_guard,
    )
    .await?;

    let http_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;
    let services = state.require_services()?;
    let principal = services.core.auth.authenticate_token(&owner.token).await?;
    let now_ts = Utc::now().timestamp();
    let now_ts_str = now_ts.to_string();

    // ---- PART A: Feishu inbound -> outbound reply -> HITL approval card -> card approval callback ----
    let feishu_inbound_event = json!({
        "schema": "2.0",
        "header": {
            "event_id": "ev-feishu-in-001",
            "event_type": "im.message.receive_v1",
            "token": feishu_ver_token
        },
        "event": {
            "sender": {
                "sender_type": "user",
                "sender_id": { "open_id": "ou_feishu_user_1" }
            },
            "message": {
                "message_id": "om_in_001",
                "chat_id": "oc_feishu_chat_1",
                "chat_type": "p2p",
                "message_type": "text",
                "content": "{\"text\":\"Please approve Q4 purchase order\"}"
            }
        }
    });
    let (feishu_in_body, feishu_in_headers) = feishu_encrypt_and_sign(
        feishu_encrypt_key,
        &now_ts_str,
        "nonce-feishu-in-1",
        &feishu_inbound_event,
    )?;
    let feishu_in_res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/events".to_string(),
            query: HashMap::new(),
            headers: feishu_in_headers,
            body: Some(feishu_in_body),
        },
    )
    .await?;
    assert_eq!(
        feishu_in_res.status, 200,
        "feishu inbound failed: {}",
        feishu_in_res.body
    );
    let feishu_in_json: Value = serde_json::from_str(&feishu_in_res.body)?;
    assert_eq!(feishu_in_json["ok"], json!(true));
    assert_eq!(feishu_in_json["forwarded"], json!(true));
    assert!(feishu_in_json["message_id"].is_string());

    // Outbound reply via Wire v2 -> hits mock Feishu OpenAPI
    let feishu_out_ack = services
        .wire
        .dispatch_channel_outbound(
            "channel-feishu",
            WireChannelOutboundParams {
                channel: "feishu".to_string(),
                conversation_ref: "oc_feishu_chat_1".to_string(),
                text: "Preparing HITL approval card for Q4 purchase order".to_string(),
                reply_to: None,
                metadata: json!({}),
            },
        )
        .await?;
    assert!(
        feishu_out_ack.ok,
        "feishu outbound failed: {feishu_out_ack:?}"
    );

    // Create L1 HITL approval + channel binding + compact <=32B IM card
    let l1_secret = "t44_feishu_l1_card_secret";
    let binding: ChannelBindingSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&owner.token),
        Some(&CreateChannelBindingRequest {
            space_id: owner.space_id,
            provider_kind: ChannelProviderKind::Feishu,
            display_name: "T44 Feishu HITL".to_string(),
            external_chat_id: "oc_feishu_chat_1".to_string(),
            conversation_id: None,
            signing_secret: Some(l1_secret.to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&owner.token),
        Some(&CreateApprovalRequest {
            space_id: owner.space_id,
            conversation_id: None,
            action_kind: "po.approve".to_string(),
            title: "Approve Q4 Purchase Order".to_string(),
            summary: "Release USD 12,000 vendor order".to_string(),
            payload_json: Some(json!({ "po_no": "PO-2026-0042" })),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let imcard: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&owner.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: approval.id,
            title: "Approve Q4 Purchase Order".to_string(),
            summary: "Click Approve to release PO-2026-0042".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(imcard.callback_token.len() <= 32);

    // Send HITL interactive card via real `feishu_send_card` Wire v2 tool
    let feishu_card_tool = services
        .tools
        .execute_approved(
            "feishu_send_card",
            &principal,
            owner.space_id,
            json!({
                "receive_id": "oc_feishu_chat_1",
                "card_id": approval.id.to_string(),
                "title": "Approve Q4 Purchase Order",
                "summary": "Release USD 12,000 vendor order",
                "callback_token": imcard.callback_token
            }),
        )
        .await?;
    assert!(
        feishu_card_tool.ok,
        "feishu_send_card failed: {}",
        feishu_card_tool.summary
    );

    // Signed encrypted Feishu card approval callback -> forwards `channel.card_action` over Wire v2
    let feishu_card_cb = json!({
        "schema": "2.0",
        "header": {
            "event_id": "ev-feishu-card-001",
            "event_type": "card.action.trigger",
            "token": feishu_ver_token
        },
        "event": {
            "operator": { "open_id": "ou_feishu_approver_1" },
            "context": {
                "open_message_id": "om_card_001",
                "open_chat_id": "oc_feishu_chat_1"
            },
            "action": {
                "value": {
                    "card_id": approval.id.to_string(),
                    "action_id": "approve",
                    "decision": "approve",
                    "callback_token": imcard.callback_token
                }
            }
        }
    });
    let (feishu_cb_body, feishu_cb_headers) = feishu_encrypt_and_sign(
        feishu_encrypt_key,
        &now_ts_str,
        "nonce-feishu-card-1",
        &feishu_card_cb,
    )?;
    let feishu_cb_res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/card".to_string(),
            query: HashMap::new(),
            headers: feishu_cb_headers,
            body: Some(feishu_cb_body),
        },
    )
    .await?;
    assert_eq!(
        feishu_cb_res.status, 200,
        "feishu card callback failed: {}",
        feishu_cb_res.body
    );
    let feishu_cb_json: Value = serde_json::from_str(&feishu_cb_res.body)?;
    assert_eq!(feishu_cb_json["ok"], json!(true));
    assert_eq!(feishu_cb_json["card"]["header"]["template"], json!("green"));

    // Close the L1 approval state via `/api/v1/channels/cards/callback`
    let l1_nonce = format!("l1-nonce-{}", Uuid::new_v4().simple());
    let l1_sig = sign_card_callback(
        l1_secret.as_bytes(),
        &imcard.callback_token,
        ApprovalDecision::Approve,
        now_ts,
        &l1_nonce,
        "feishu:ou_feishu_approver_1",
    )?;
    let l1_resolved: ChannelImCardCallbackResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: imcard.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: l1_nonce,
            signature: l1_sig,
            actor_external_id: "feishu:ou_feishu_approver_1".to_string(),
            note: Some("Approved from Feishu card".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(l1_resolved.verified);
    assert_eq!(l1_resolved.card.status, ChannelCardStatus::Approved);
    let approval_after: ApprovalSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", approval.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approval_after.status, ApprovalStatus::Approved);

    // ---- PART B: WeCom echostr verify -> encrypted inbound -> outbound -> HITL card -> approval callback ----
    let wecom_echo_plain = "wecom_echostr_t44_ok";
    let wecom_echo_enc = wecom_encrypt_payload(wecom_corp_id, wecom_aes_key, wecom_echo_plain)?;
    let wecom_echo_sig = wecom_sign(
        wecom_token,
        &now_ts_str,
        "nonce-wecom-echo-1",
        &wecom_echo_enc,
    );
    let mut wecom_echo_query = HashMap::new();
    wecom_echo_query.insert("msg_signature".to_string(), wecom_echo_sig);
    wecom_echo_query.insert("timestamp".to_string(), now_ts_str.clone());
    wecom_echo_query.insert("nonce".to_string(), "nonce-wecom-echo-1".to_string());
    wecom_echo_query.insert("echostr".to_string(), wecom_echo_enc);
    let wecom_echo_res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "GET".to_string(),
            path: "/webhook/wecom/callback".to_string(),
            query: wecom_echo_query,
            headers: HashMap::new(),
            body: None,
        },
    )
    .await?;
    assert_eq!(wecom_echo_res.status, 200);
    assert_eq!(wecom_echo_res.body, wecom_echo_plain);

    // Encrypted WeCom inbound DM XML
    let wecom_in_xml = format!(
        "<xml>\
         <ToUserName><![CDATA[{wecom_corp_id}]]></ToUserName>\
         <FromUserName><![CDATA[wecom_user_alice]]></FromUserName>\
         <CreateTime>{now_ts}</CreateTime>\
         <MsgType><![CDATA[text]]></MsgType>\
         <Content><![CDATA[Need discount approval]]></Content>\
         <MsgId>9001001</MsgId>\
         <AgentID>1000042</AgentID>\
         </xml>"
    );
    let (wecom_in_body, wecom_in_query) = wecom_build_signed_xml(
        wecom_corp_id,
        wecom_token,
        wecom_aes_key,
        &now_ts_str,
        "nonce-wecom-in-1",
        &wecom_in_xml,
    )?;
    let wecom_in_res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/callback".to_string(),
            query: wecom_in_query,
            headers: HashMap::new(),
            body: Some(wecom_in_body),
        },
    )
    .await?;
    assert_eq!(
        wecom_in_res.status, 200,
        "wecom inbound failed: {}",
        wecom_in_res.body
    );
    assert_eq!(wecom_in_res.body, "success");

    // Outbound WeCom reply via Wire v2
    let wecom_out_ack = services
        .wire
        .dispatch_channel_outbound(
            "channel-wecom",
            WireChannelOutboundParams {
                channel: "wecom".to_string(),
                conversation_ref: "user:wecom_user_alice".to_string(),
                text: "Discount approval card dispatched".to_string(),
                reply_to: None,
                metadata: json!({}),
            },
        )
        .await?;
    assert!(wecom_out_ack.ok, "wecom outbound failed: {wecom_out_ack:?}");

    // Send WeCom HITL approval card via `wecom_send_approval_card` tool
    let wecom_card_tool = services
        .tools
        .execute_approved(
            "wecom_send_approval_card",
            &principal,
            owner.space_id,
            json!({
                "to_user": "wecom_user_alice",
                "approval_id": "appr-wecom-42",
                "title": "Discount Approval",
                "description": "Approve 12% seasonal discount",
                "callback_token": "wc_tok_42"
            }),
        )
        .await?;
    assert!(
        wecom_card_tool.ok,
        "wecom_send_approval_card failed: {}",
        wecom_card_tool.summary
    );

    // Signed encrypted WeCom HITL card approval callback
    let wecom_card_xml = format!(
        "<xml>\
         <ToUserName><![CDATA[{wecom_corp_id}]]></ToUserName>\
         <FromUserName><![CDATA[wecom_approver_boss]]></FromUserName>\
         <CreateTime>{now_ts}</CreateTime>\
         <MsgType><![CDATA[event]]></MsgType>\
         <Event><![CDATA[template_card_event]]></Event>\
         <EventKey><![CDATA[approve:appr-wecom-42]]></EventKey>\
         <TaskId><![CDATA[appr-wecom-42]]></TaskId>\
         <CardType><![CDATA[button_interaction]]></CardType>\
         <CallbackToken><![CDATA[wc_tok_42]]></CallbackToken>\
         <AgentID>1000042</AgentID>\
         </xml>"
    );
    let (wecom_card_body, wecom_card_query) = wecom_build_signed_xml(
        wecom_corp_id,
        wecom_token,
        wecom_aes_key,
        &now_ts_str,
        "nonce-wecom-card-1",
        &wecom_card_xml,
    )?;
    let wecom_card_res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/card".to_string(),
            query: wecom_card_query,
            headers: HashMap::new(),
            body: Some(wecom_card_body),
        },
    )
    .await?;
    assert_eq!(
        wecom_card_res.status, 200,
        "wecom card callback failed: {}",
        wecom_card_res.body
    );
    let wecom_card_json: Value = serde_json::from_str(&wecom_card_res.body)?;
    assert_eq!(wecom_card_json["ok"], json!(true));
    assert_eq!(wecom_card_json["decision"], json!("approve"));
    assert_eq!(wecom_card_json["action_id"], json!("appr-wecom-42"));
    assert!(wecom_card_json["message_id"].is_string());

    // Confirm mock outbound server captured both Feishu (text + interactive card) and WeCom (text + template_card)
    let captured = mock_api_state.outbound.lock().await;
    let feishu_calls: Vec<&CapturedOutbound> =
        captured.iter().filter(|c| c.provider == "feishu").collect();
    let wecom_calls: Vec<&CapturedOutbound> =
        captured.iter().filter(|c| c.provider == "wecom").collect();
    assert!(
        feishu_calls.len() >= 2,
        "expected >=2 outbound calls to mock Feishu API, got {}",
        feishu_calls.len()
    );
    assert!(
        feishu_calls.iter().any(|c| {
            c.path == "/open-apis/im/v1/messages" && c.body["msg_type"] == json!("interactive")
        }),
        "expected Feishu interactive HITL card outbound call: {feishu_calls:?}"
    );
    assert!(
        wecom_calls.len() >= 2,
        "expected >=2 outbound calls to mock WeCom API, got {}",
        wecom_calls.len()
    );
    assert!(
        wecom_calls.iter().any(|c| {
            c.path == "/cgi-bin/message/send" && c.body["msgtype"] == json!("template_card")
        }),
        "expected WeCom template_card HITL outbound call: {wecom_calls:?}"
    );
    drop(captured);

    // Clean teardown & zero-zombie check
    feishu_guard.kill_and_wait().await?;
    wecom_guard.kill_and_wait().await?;
    wait_for_plugin_unregistered(&app, &owner.token, "channel-feishu").await?;
    wait_for_plugin_unregistered(&app, &owner.token, "channel-wecom").await?;

    mock_api_task.abort();
    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

// ============================================================================
// Test 2: channel-email live Wire v2 + loopback IMAP/SMTP + threading + CAS
// ============================================================================

#[tokio::test]
async fn e2e_v0_7_email_live_wire_v2_imap_smtp_threading_and_cas()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let Some(email_bin) = resolve_plugin_bin("channel-email")? else {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "t44-email").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "T44 Email Sidecar PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Seed mock IMAP inbox with a 2-message thread + binary attachment
    let attachment_raw = b"FDBASE-PURE-RUST-CAS-ATTACHMENT-PAYLOAD-2026-ZERO-BASE64-BLOAT";
    let expected_cas_sha256 = sha256_hex(attachment_raw);
    let attachment_b64 = BASE64_STANDARD.encode(attachment_raw);

    let root_msg = format!(
        "Message-ID: <root-contract-100@client.example>\r\n\
         Date: Wed, 30 Dec 2026 09:00:00 +0000\r\n\
         From: Alice Buyer <alice@client.example>\r\n\
         To: Desk <desk@fdbase.local>\r\n\
         Subject: Q4 Supply Contract\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: multipart/mixed; boundary=\"bnd-t44-001\"\r\n\
         \r\n\
         --bnd-t44-001\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         \r\n\
         Please review the attached Q4 supply contract.\r\n\
         --bnd-t44-001\r\n\
         Content-Type: application/pdf; name=\"contract-q4.pdf\"\r\n\
         Content-Disposition: attachment; filename=\"contract-q4.pdf\"\r\n\
         Content-Transfer-Encoding: base64\r\n\
         \r\n\
         {attachment_b64}\r\n\
         --bnd-t44-001--\r\n"
    );

    let reply_msg = "Message-ID: <reply-contract-101@client.example>\r\n\
         In-Reply-To: <root-contract-100@client.example>\r\n\
         References: <root-contract-100@client.example>\r\n\
         Date: Wed, 30 Dec 2026 09:15:00 +0000\r\n\
         From: Bob Legal <bob@client.example>\r\n\
         To: Desk <desk@fdbase.local>\r\n\
         Subject: Re: Q4 Supply Contract\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         \r\n\
         Updated clause 4 is confirmed.\r\n";

    let (imap_port, imap_task) =
        start_mock_imap_server(vec![root_msg.into_bytes(), reply_msg.as_bytes().to_vec()]).await?;
    let (smtp_port, smtp_captured, smtp_task) = start_mock_smtp_server().await?;

    let archive_dir = TempDirGuard::new("email-archive")?;
    let index_path = archive_dir.path().join("archive.jsonl");
    let cas_dir = archive_dir.path().join("cas");
    let index_str = index_path.to_string_lossy().to_string();
    let cas_str = cas_dir.to_string_lossy().to_string();
    let imap_port_str = imap_port.to_string();
    let smtp_port_str = smtp_port.to_string();

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server_addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let email_wire_url = format!("ws://{server_addr}/api/v1/ext/wire/ws?plugin_id=channel-email");
    let mut email_guard = SidecarGuard::spawn(
        &email_bin,
        &[
            ("FDBASE_WIRE_URL", &email_wire_url),
            ("FDBASE_PLUGIN_TOKEN", &rw_pat.token),
            ("FDBASE_PLUGIN_ID", "channel-email"),
            ("EMAIL_IMAP_HOST", "127.0.0.1"),
            ("EMAIL_IMAP_PORT", &imap_port_str),
            ("EMAIL_IMAP_USER", "desk@fdbase.local"),
            ("EMAIL_IMAP_PASS", "mock-imap-pass"),
            ("EMAIL_SMTP_HOST", "127.0.0.1"),
            ("EMAIL_SMTP_PORT", &smtp_port_str),
            ("EMAIL_SMTP_USER", "desk@fdbase.local"),
            ("EMAIL_SMTP_PASS", "mock-smtp-pass"),
            ("EMAIL_SMTP_FROM", "desk@fdbase.local"),
            ("EMAIL_ARCHIVE_INDEX_PATH", &index_str),
            ("EMAIL_ARCHIVE_CAS_DIR", &cas_str),
        ],
    )?;

    wait_for_plugin_registered(
        &app,
        &owner.token,
        "channel-email",
        &["email_fetch_inbox", "email_archive_search", "email_send"],
        &mut email_guard,
    )
    .await?;

    let services = state.require_services()?;
    let principal = services.core.auth.authenticate_token(&owner.token).await?;

    // 1. Fetch inbox via live Wire v2 tool and forward inbound to WireHub
    let fetch_out = services
        .tools
        .execute_read_only(
            "email_fetch_inbox",
            &principal,
            owner.space_id,
            json!({
                "limit": 10,
                "forward_inbound": true
            }),
        )
        .await?;
    assert!(
        fetch_out.ok,
        "email_fetch_inbox failed: {}",
        fetch_out.summary
    );
    assert_eq!(fetch_out.result_json["fetched_count"], json!(2));
    assert_eq!(fetch_out.result_json["archived_count"], json!(2));
    assert_eq!(fetch_out.result_json["forwarded_count"], json!(2));

    let fetched_msgs = fetch_out.result_json["messages"]
        .as_array()
        .ok_or("expected messages array in email_fetch_inbox result")?;
    assert_eq!(fetched_msgs.len(), 2);

    // 2. Verify In-Reply-To / References thread merge
    let thread_0 = fetched_msgs[0]["thread_id"]
        .as_str()
        .ok_or("missing thread_id on msg 0")?;
    let thread_1 = fetched_msgs[1]["thread_id"]
        .as_str()
        .ok_or("missing thread_id on msg 1")?;
    assert!(
        thread_0.starts_with("thread-"),
        "expected deterministic thread-... ID, got '{thread_0}'"
    );
    assert_eq!(
        thread_0, thread_1,
        "reply email must merge into the exact same thread_id as root email"
    );
    assert_eq!(
        fetched_msgs[1]["root_message_id"],
        json!("root-contract-100@client.example")
    );

    // 3. Verify streaming SHA-256 CAS attachment archival & zero Base64 bloat in index/result
    let root_attachments = fetched_msgs[0]["attachments"]
        .as_array()
        .ok_or("missing attachments array on root email")?;
    assert_eq!(root_attachments.len(), 1);
    assert_eq!(root_attachments[0]["filename"], json!("contract-q4.pdf"));
    assert_eq!(
        root_attachments[0]["byte_len"],
        json!(attachment_raw.len() as u64)
    );
    assert_eq!(
        root_attachments[0]["cas_sha256"],
        json!(expected_cas_sha256)
    );

    let serialized_fetch = serde_json::to_string(&fetch_out.result_json)?;
    assert!(
        !serialized_fetch.contains(&attachment_b64),
        "archive JSON must not contain raw Base64 attachment bloat"
    );
    let index_contents = fs::read_to_string(&index_path)?;
    assert!(
        !index_contents.contains(&attachment_b64),
        "JSONL archive index must not persist raw Base64 attachment payloads"
    );
    let cas_blob_path = cas_dir
        .join(&expected_cas_sha256[..2])
        .join(&expected_cas_sha256);
    assert!(
        cas_blob_path.is_file(),
        "expected CAS blob file at '{}'",
        cas_blob_path.display()
    );
    assert_eq!(fs::read(&cas_blob_path)?, attachment_raw);

    // 4. Archive search by thread_id returns both messages
    let search_out = services
        .tools
        .execute_read_only(
            "email_archive_search",
            &principal,
            owner.space_id,
            json!({ "thread_id": thread_0 }),
        )
        .await?;
    assert!(search_out.ok);
    assert_eq!(search_out.result_json["total"], json!(2));

    // 5. Outbound SMTP threaded reply via Wire v2 `channel.outbound`
    let outbound_ack = services
        .wire
        .dispatch_channel_outbound(
            "channel-email",
            WireChannelOutboundParams {
                channel: "channel-email".to_string(),
                conversation_ref: thread_0.to_string(),
                text: "Confirmed and archived in FDBase.".to_string(),
                reply_to: None,
                metadata: json!({}),
            },
        )
        .await?;
    assert!(
        outbound_ack.ok,
        "channel-email outbound SMTP reply failed: {outbound_ack:?}"
    );
    assert!(outbound_ack.message_id.is_some());

    let sent_emails = smtp_captured.lock().await;
    assert_eq!(sent_emails.len(), 1, "expected 1 SMTP reply captured");
    let sent = &sent_emails[0];
    assert!(
        sent.mail_from.contains("desk@fdbase.local"),
        "expected SMTP MAIL FROM desk@fdbase.local, got '{}'",
        sent.mail_from
    );
    assert!(
        sent.rcpt_to
            .iter()
            .any(|r| r.contains("bob@client.example")),
        "expected SMTP RCPT TO bob@client.example, got {:?}",
        sent.rcpt_to
    );
    assert!(
        sent.raw_data
            .contains("In-Reply-To: <reply-contract-101@client.example>"),
        "missing In-Reply-To threading header in SMTP payload:\n{}",
        sent.raw_data
    );
    assert!(
        sent.raw_data.contains("<root-contract-100@client.example>"),
        "missing root References header in SMTP payload:\n{}",
        sent.raw_data
    );
    assert!(
        sent.raw_data.contains("Confirmed and archived in FDBase."),
        "missing reply body in SMTP payload:\n{}",
        sent.raw_data
    );
    drop(sent_emails);

    email_guard.kill_and_wait().await?;
    wait_for_plugin_unregistered(&app, &owner.token, "channel-email").await?;

    imap_task.abort();
    smtp_task.abort();
    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    drop(archive_dir);
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

// ============================================================================
// Test 3: Red-team callback hardening (forged / expired / replay / >32B token)
// ============================================================================

#[tokio::test]
async fn e2e_v0_7_channel_callback_redteam_blocks_forged_expired_replay_and_oversized_token()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let Some(feishu_bin) = resolve_plugin_bin("channel-feishu")? else {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Ok(());
    };
    let Some(wecom_bin) = resolve_plugin_bin("channel-wecom")? else {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "t44-redteam").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "T44 Redteam Sidecar PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server_addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let feishu_encrypt_key = "feishu-redteam-key-2026";
    let feishu_ver_token = "feishu-redteam-ver";
    let feishu_wire_url = format!("ws://{server_addr}/api/v1/ext/wire/ws?plugin_id=channel-feishu");
    let mut feishu_guard = SidecarGuard::spawn(
        &feishu_bin,
        &[
            ("FDBASE_WIRE_URL", &feishu_wire_url),
            ("FDBASE_PLUGIN_TOKEN", &rw_pat.token),
            ("FDBASE_PLUGIN_ID", "channel-feishu"),
            ("FEISHU_ENCRYPT_KEY", feishu_encrypt_key),
            ("FEISHU_VERIFICATION_TOKEN", feishu_ver_token),
            ("FEISHU_DRY_RUN", "true"),
        ],
    )?;

    let wecom_corp_id = "ww_redteam_corp";
    let wecom_token = "wecom_redteam_tok";
    let wecom_aes_key = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY";
    let wecom_wire_url = format!("ws://{server_addr}/api/v1/ext/wire/ws?plugin_id=channel-wecom");
    let mut wecom_guard = SidecarGuard::spawn(
        &wecom_bin,
        &[
            ("FDBASE_WIRE_URL", &wecom_wire_url),
            ("FDBASE_PLUGIN_TOKEN", &rw_pat.token),
            ("FDBASE_PLUGIN_ID", "channel-wecom"),
            ("WECOM_CORP_ID", wecom_corp_id),
            ("WECOM_TOKEN", wecom_token),
            ("WECOM_ENCODING_AES_KEY", wecom_aes_key),
        ],
    )?;

    wait_for_plugin_registered(
        &app,
        &owner.token,
        "channel-feishu",
        &["feishu_send_card"],
        &mut feishu_guard,
    )
    .await?;
    wait_for_plugin_registered(
        &app,
        &owner.token,
        "channel-wecom",
        &["wecom_send_approval_card"],
        &mut wecom_guard,
    )
    .await?;

    let http_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;
    let now_ts = Utc::now().timestamp();
    let now_ts_str = now_ts.to_string();
    let expired_ts_str = (now_ts - 600).to_string();
    let oversized_token = "x".repeat(40);

    // ---- Feishu Red-Team Matrix (all 4 attack vectors -> 401/403) ----
    let feishu_challenge = json!({
        "type": "url_verification",
        "token": feishu_ver_token,
        "challenge": "challenge-ok"
    });

    // 1. Forged X-Lark-Signature
    let (body_forged, mut headers_forged) = feishu_encrypt_and_sign(
        feishu_encrypt_key,
        &now_ts_str,
        "feishu-rt-forged",
        &feishu_challenge,
    )?;
    headers_forged.insert("X-Lark-Signature".to_string(), "0".repeat(64));
    let res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/events".to_string(),
            query: HashMap::new(),
            headers: headers_forged,
            body: Some(body_forged),
        },
    )
    .await?;
    assert!(
        matches!(res.status, 401 | 403),
        "Feishu forged signature must be 401/403, got {} ({})",
        res.status,
        res.body
    );

    // 2. Expired timestamp (-600s) even with valid signature
    let (body_exp, headers_exp) = feishu_encrypt_and_sign(
        feishu_encrypt_key,
        &expired_ts_str,
        "feishu-rt-expired",
        &feishu_challenge,
    )?;
    let res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/events".to_string(),
            query: HashMap::new(),
            headers: headers_exp,
            body: Some(body_exp),
        },
    )
    .await?;
    assert!(
        matches!(res.status, 401 | 403),
        "Feishu expired timestamp must be 401/403, got {} ({})",
        res.status,
        res.body
    );

    // 3. Replayed nonce (1st valid -> 200, 2nd identical -> 401/403)
    let (body_rep, headers_rep) = feishu_encrypt_and_sign(
        feishu_encrypt_key,
        &now_ts_str,
        "feishu-rt-replay-nonce",
        &feishu_challenge,
    )?;
    let first = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/events".to_string(),
            query: HashMap::new(),
            headers: headers_rep.clone(),
            body: Some(body_rep.clone()),
        },
    )
    .await?;
    assert_eq!(first.status, 200, "initial Feishu request must succeed");

    let replay = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/events".to_string(),
            query: HashMap::new(),
            headers: headers_rep,
            body: Some(body_rep),
        },
    )
    .await?;
    assert!(
        matches!(replay.status, 401 | 403),
        "Feishu replayed nonce must be 401/403, got {} ({})",
        replay.status,
        replay.body
    );

    // 4. Oversized >32B callback_token on Feishu card callback
    let feishu_oversized_card = json!({
        "schema": "2.0",
        "header": {
            "event_id": "ev-feishu-oversized",
            "event_type": "card.action.trigger",
            "token": feishu_ver_token
        },
        "event": {
            "operator": { "open_id": "ou_attacker" },
            "action": {
                "value": {
                    "card_id": "card-rt-1",
                    "action_id": "approve",
                    "decision": "approve",
                    "callback_token": oversized_token
                }
            }
        }
    });
    let (body_big, headers_big) = feishu_encrypt_and_sign(
        feishu_encrypt_key,
        &now_ts_str,
        "feishu-rt-oversized",
        &feishu_oversized_card,
    )?;
    let res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-feishu",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/feishu/card".to_string(),
            query: HashMap::new(),
            headers: headers_big,
            body: Some(body_big),
        },
    )
    .await?;
    assert!(
        matches!(res.status, 401 | 403),
        "Feishu oversized callback_token must be 401/403, got {} ({})",
        res.status,
        res.body
    );

    // ---- WeCom Red-Team Matrix (all 4 attack vectors -> 401/403) ----
    let wecom_dm_xml = format!(
        "<xml>\
         <ToUserName><![CDATA[{wecom_corp_id}]]></ToUserName>\
         <FromUserName><![CDATA[wecom_user_rt]]></FromUserName>\
         <CreateTime>{now_ts}</CreateTime>\
         <MsgType><![CDATA[text]]></MsgType>\
         <Content><![CDATA[redteam check]]></Content>\
         <MsgId>999001</MsgId>\
         </xml>"
    );

    // 1. Forged msg_signature
    let (wc_forged_body, mut wc_forged_query) = wecom_build_signed_xml(
        wecom_corp_id,
        wecom_token,
        wecom_aes_key,
        &now_ts_str,
        "wecom-rt-forged",
        &wecom_dm_xml,
    )?;
    wc_forged_query.insert("msg_signature".to_string(), "f".repeat(40));
    let res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/callback".to_string(),
            query: wc_forged_query,
            headers: HashMap::new(),
            body: Some(wc_forged_body),
        },
    )
    .await?;
    assert!(
        matches!(res.status, 401 | 403),
        "WeCom forged signature must be 401/403, got {} ({})",
        res.status,
        res.body
    );

    // 2. Expired timestamp (-600s) even with valid signature
    let (wc_exp_body, wc_exp_query) = wecom_build_signed_xml(
        wecom_corp_id,
        wecom_token,
        wecom_aes_key,
        &expired_ts_str,
        "wecom-rt-expired",
        &wecom_dm_xml,
    )?;
    let res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/callback".to_string(),
            query: wc_exp_query,
            headers: HashMap::new(),
            body: Some(wc_exp_body),
        },
    )
    .await?;
    assert!(
        matches!(res.status, 401 | 403),
        "WeCom expired timestamp must be 401/403, got {} ({})",
        res.status,
        res.body
    );

    // 3. Replayed nonce (1st valid -> 200, 2nd identical -> 401/403)
    let (wc_rep_body, wc_rep_query) = wecom_build_signed_xml(
        wecom_corp_id,
        wecom_token,
        wecom_aes_key,
        &now_ts_str,
        "wecom-rt-replay-nonce",
        &wecom_dm_xml,
    )?;
    let first_wc = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/callback".to_string(),
            query: wc_rep_query.clone(),
            headers: HashMap::new(),
            body: Some(wc_rep_body.clone()),
        },
    )
    .await?;
    assert_eq!(first_wc.status, 200, "initial WeCom request must succeed");

    let replay_wc = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/callback".to_string(),
            query: wc_rep_query,
            headers: HashMap::new(),
            body: Some(wc_rep_body),
        },
    )
    .await?;
    assert!(
        matches!(replay_wc.status, 401 | 403),
        "WeCom replayed nonce must be 401/403, got {} ({})",
        replay_wc.status,
        replay_wc.body
    );

    // 4. Oversized >32B callback_token on WeCom card callback (in decrypted XML + header)
    let wecom_oversized_xml = format!(
        "<xml>\
         <ToUserName><![CDATA[{wecom_corp_id}]]></ToUserName>\
         <FromUserName><![CDATA[wecom_attacker]]></FromUserName>\
         <CreateTime>{now_ts}</CreateTime>\
         <MsgType><![CDATA[event]]></MsgType>\
         <Event><![CDATA[template_card_event]]></Event>\
         <EventKey><![CDATA[approve:appr-rt-99]]></EventKey>\
         <CallbackToken><![CDATA[{oversized_token}]]></CallbackToken>\
         </xml>"
    );
    let (wc_big_body, wc_big_query) = wecom_build_signed_xml(
        wecom_corp_id,
        wecom_token,
        wecom_aes_key,
        &now_ts_str,
        "wecom-rt-oversized",
        &wecom_oversized_xml,
    )?;
    let res = invoke_plugin_http(
        &http_client,
        server_addr,
        &owner.token,
        "channel-wecom",
        WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/wecom/card".to_string(),
            query: wc_big_query,
            headers: HashMap::new(),
            body: Some(wc_big_body),
        },
    )
    .await?;
    assert!(
        matches!(res.status, 401 | 403),
        "WeCom oversized callback_token must be 401/403, got {} ({})",
        res.status,
        res.body
    );

    feishu_guard.kill_and_wait().await?;
    wecom_guard.kill_and_wait().await?;
    wait_for_plugin_unregistered(&app, &owner.token, "channel-feishu").await?;
    wait_for_plugin_unregistered(&app, &owner.token, "channel-wecom").await?;

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
