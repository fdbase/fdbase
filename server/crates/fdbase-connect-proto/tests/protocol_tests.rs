// reason: integration test helpers use expect() for clear assertion failure messages
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::path::PathBuf;

use fdbase_connect_proto::{
    BINARY_FRAME_HEADER_LEN, BinaryFrameType, CloseReason, DhKeypair, DhPublicKey, HandshakeState,
    MAX_FRAME_PAYLOAD_BYTES, MboxEnvelope, NoisePattern, PROTOCOL_VERSION, PrioritySendScheduler,
    ProtoError, RelayControl, RequestSigInput, RouteMode, SendPriority, SignedAcl, SigningKeypair,
    build_mbox_aad, build_prologue, canonical_request_string, check_version_floor,
    decode_binary_frame, derive_sas_6digit, encode_b64url, encode_binary_frame, open_mbox,
    seal_mbox, sha256_hex, sign_request, verify_request,
};
use serde_json::{Value, json};

fn vectors_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../docs/contracts/fixtures/remote-channel-vectors.json")
}

fn fixed_bytes(start: u8) -> [u8; 32] {
    std::array::from_fn(|i| start.wrapping_add(i as u8))
}

fn build_golden_vectors() -> Value {
    // 1. Noise_IK_25519_AESGCM_SHA256 (route_mode = "relay")
    let i_static_sk = fixed_bytes(0x01);
    let i_eph_sk = fixed_bytes(0x21);
    let r_static_sk = fixed_bytes(0x41);
    let r_eph_sk = fixed_bytes(0x61);

    let i_static = DhKeypair::from_secret_bytes(i_static_sk);
    let i_eph = DhKeypair::from_secret_bytes(i_eph_sk);
    let r_static = DhKeypair::from_secret_bytes(r_static_sk);
    let r_eph = DhKeypair::from_secret_bytes(r_eph_sk);

    let prologue_ik = build_prologue(NoisePattern::Ik, RouteMode::Relay);
    let mut init_ik = HandshakeState::new(
        NoisePattern::Ik,
        true,
        RouteMode::Relay,
        i_static.clone(),
        Some(r_static.public_key()),
    )
    .expect("init IK")
    .with_ephemeral(i_eph.clone());
    let mut resp_ik = HandshakeState::new(
        NoisePattern::Ik,
        false,
        RouteMode::Relay,
        r_static.clone(),
        None,
    )
    .expect("resp IK")
    .with_ephemeral(r_eph.clone());

    let msg1_pt = b"fdbase-hello-v1";
    let msg1_wire = init_ik.write_message(msg1_pt).expect("write msg1");
    let msg1_dec = resp_ik.read_message(&msg1_wire).expect("read msg1");
    assert_eq!(msg1_dec, msg1_pt);

    let msg2_pt = b"fdbase-ack-v1";
    let msg2_wire = resp_ik.write_message(msg2_pt).expect("write msg2");
    let msg2_dec = init_ik.read_message(&msg2_wire).expect("read msg2");
    assert_eq!(msg2_dec, msg2_pt);

    let mut init_tr = init_ik.into_transport().expect("init transport");
    let mut resp_tr = resp_ik.into_transport().expect("resp transport");
    assert_eq!(init_tr.handshake_hash, resp_tr.handshake_hash);

    let i2r_key = init_tr.tx.key.expect("i2r key");
    let r2i_key = resp_tr.tx.key.expect("r2i key");

    let t1_pt = b"{\"req_id\":1,\"op\":\"ping\"}";
    let t1_ct = init_tr.encrypt(b"", t1_pt).expect("enc t1");
    assert_eq!(resp_tr.decrypt(b"", &t1_ct).expect("dec t1"), t1_pt);

    let t2_pt = b"{\"req_id\":1,\"ok\":true}";
    let t2_ct = resp_tr.encrypt(b"", t2_pt).expect("enc t2");
    assert_eq!(init_tr.decrypt(b"", &t2_ct).expect("dec t2"), t2_pt);

    let t3_ad = b"req:2";
    let t3_pt = b"approve:grant-42";
    let t3_ct = init_tr.encrypt(t3_ad, t3_pt).expect("enc t3");
    assert_eq!(resp_tr.decrypt(t3_ad, &t3_ct).expect("dec t3"), t3_pt);

    // 2. Noise_XX_25519_AESGCM_SHA256 (route_mode = "direct_lan") + 6-digit SAS
    let mut init_xx = HandshakeState::new(
        NoisePattern::Xx,
        true,
        RouteMode::DirectLan,
        i_static.clone(),
        None,
    )
    .expect("init XX")
    .with_ephemeral(i_eph.clone());
    let mut resp_xx = HandshakeState::new(
        NoisePattern::Xx,
        false,
        RouteMode::DirectLan,
        r_static.clone(),
        None,
    )
    .expect("resp XX")
    .with_ephemeral(r_eph.clone());
    let xx_m1 = init_xx.write_message(b"pair-init").expect("xx m1");
    assert_eq!(
        resp_xx.read_message(&xx_m1).expect("read xx m1"),
        b"pair-init"
    );
    let xx_m2 = resp_xx.write_message(b"pair-resp").expect("xx m2");
    assert_eq!(
        init_xx.read_message(&xx_m2).expect("read xx m2"),
        b"pair-resp"
    );
    let xx_m3 = init_xx.write_message(b"pair-done").expect("xx m3");
    assert_eq!(
        resp_xx.read_message(&xx_m3).expect("read xx m3"),
        b"pair-done"
    );
    let xx_init_tr = init_xx.into_transport().expect("xx init tr");
    let xx_resp_tr = resp_xx.into_transport().expect("xx resp tr");
    assert_eq!(xx_init_tr.handshake_hash, xx_resp_tr.handshake_hash);

    let host_sign_seed = fixed_bytes(0x81);
    let device_sign_seed = fixed_bytes(0xa1);
    let host_sign = SigningKeypair::from_seed(host_sign_seed);
    let device_sign = SigningKeypair::from_seed(device_sign_seed);
    let sas_code = derive_sas_6digit(
        &xx_init_tr.handshake_hash,
        &host_sign.public_key(),
        &device_sign.public_key(),
    );

    // 3. Noise_IKpsk2_25519_AESGCM_SHA256 (route_mode = "direct_wss")
    let psk = fixed_bytes(0xc1);
    let mut init_psk = HandshakeState::new(
        NoisePattern::Ikpsk2,
        true,
        RouteMode::DirectWss,
        i_static.clone(),
        Some(r_static.public_key()),
    )
    .expect("init IKpsk2")
    .with_ephemeral(i_eph.clone())
    .with_psk(psk);
    let mut resp_psk = HandshakeState::new(
        NoisePattern::Ikpsk2,
        false,
        RouteMode::DirectWss,
        r_static.clone(),
        None,
    )
    .expect("resp IKpsk2")
    .with_ephemeral(r_eph.clone())
    .with_psk(psk);
    let psk_m1 = init_psk.write_message(b"qr-join").expect("psk m1");
    assert_eq!(
        resp_psk.read_message(&psk_m1).expect("read psk m1"),
        b"qr-join"
    );
    let psk_m2 = resp_psk.write_message(b"qr-ok").expect("psk m2");
    assert_eq!(
        init_psk.read_message(&psk_m2).expect("read psk m2"),
        b"qr-ok"
    );
    let psk_tr = init_psk.into_transport().expect("psk tr");

    // 4. FDBase-Sig
    let sig_ts = 1_798_848_000_i64; // 2027-01-02T00:00:00Z
    let sig_input = RequestSigInput {
        method: "GET",
        authority: "relay.fdbase.com",
        path_and_query: "/v1/relay/device/host-alpha?v=1",
        timestamp: sig_ts,
        nonce: "nonce_0123456789abcdef",
        body: b"",
    };
    let canonical = canonical_request_string(&sig_input);
    let raw_sig = device_sign.sign(canonical.as_bytes());
    let header_value = sign_request(&device_sign, &sig_input).expect("sign request");

    // 5. Relay Wire v1 Binary frames
    let data_payload = b"opaque-e2ee-ciphertext-bytes";
    let data_encoded =
        encode_binary_frame(BinaryFrameType::Data, 42, data_payload).expect("encode data");
    let hs_payload = b"noise-handshake-msg";
    let hs_encoded =
        encode_binary_frame(BinaryFrameType::Handshake, 7, hs_payload).expect("encode hs");

    // 6. mbox offline envelope
    let mbox_eph_sk = fixed_bytes(0xd1);
    let mbox_eph = DhKeypair::from_secret_bytes(mbox_eph_sk);
    let mbox_meta = (
        "host-alpha",
        "dev-ios-01",
        "mbox_nonce_0001",
        sig_ts,
        86_400,
    );
    let mbox_pt = b"{\"kind\":\"approval\",\"req_id\":\"apr-7\",\"decision\":\"allow\"}";
    let mbox_aad = build_mbox_aad(
        mbox_meta.0,
        mbox_meta.1,
        mbox_meta.2,
        mbox_meta.3,
        mbox_meta.4,
    );
    let mbox_env = seal_mbox(
        mbox_meta,
        &r_static.public_key(),
        &device_sign,
        Some(&mbox_eph),
        mbox_pt,
    )
    .expect("seal mbox");

    json!({
        "meta": {
            "schema_version": 1,
            "protocol_version": PROTOCOL_VERSION,
            "min_client_version": "1.0.0",
            "min_host_version": "1.0.0",
            "cipher": "AES-256-GCM",
            "hash": "SHA-256",
            "noise_nonce_layout": "4-byte-zero || 8-byte-big-endian-counter",
            "prologue_format": "b\"fdbase-e2ee-v1\" || suite_id || route_mode",
            "note": "Deterministic synthetic test vectors only (zero real keys). Shared across Rust, iOS Swift CryptoKit, and Web/NSH WebCrypto."
        },
        "noise_ik": {
            "pattern": NoisePattern::Ik.protocol_name(),
            "route_mode": RouteMode::Relay.as_str(),
            "prologue_utf8": String::from_utf8_lossy(&prologue_ik),
            "prologue_hex": hex::encode(&prologue_ik),
            "initiator_static_sk_hex": hex::encode(i_static_sk),
            "initiator_static_pk_hex": hex::encode(i_static.public_key().0),
            "initiator_ephemeral_sk_hex": hex::encode(i_eph_sk),
            "initiator_ephemeral_pk_hex": hex::encode(i_eph.public_key().0),
            "responder_static_sk_hex": hex::encode(r_static_sk),
            "responder_static_pk_hex": hex::encode(r_static.public_key().0),
            "responder_ephemeral_sk_hex": hex::encode(r_eph_sk),
            "responder_ephemeral_pk_hex": hex::encode(r_eph.public_key().0),
            "msg1_payload_utf8": String::from_utf8_lossy(msg1_pt),
            "msg1_payload_hex": hex::encode(msg1_pt),
            "msg1_wire_hex": hex::encode(&msg1_wire),
            "msg2_payload_utf8": String::from_utf8_lossy(msg2_pt),
            "msg2_payload_hex": hex::encode(msg2_pt),
            "msg2_wire_hex": hex::encode(&msg2_wire),
            "handshake_hash_hex": hex::encode(init_tr.handshake_hash),
            "transport_i2r_key_hex": hex::encode(i2r_key),
            "transport_r2i_key_hex": hex::encode(r2i_key),
            "transport_messages": [
                {
                    "direction": "i2r",
                    "nonce_counter": 0,
                    "ad_hex": "",
                    "plaintext_utf8": String::from_utf8_lossy(t1_pt),
                    "plaintext_hex": hex::encode(t1_pt),
                    "ciphertext_hex": hex::encode(&t1_ct)
                },
                {
                    "direction": "r2i",
                    "nonce_counter": 0,
                    "ad_hex": "",
                    "plaintext_utf8": String::from_utf8_lossy(t2_pt),
                    "plaintext_hex": hex::encode(t2_pt),
                    "ciphertext_hex": hex::encode(&t2_ct)
                },
                {
                    "direction": "i2r",
                    "nonce_counter": 1,
                    "ad_hex": hex::encode(t3_ad),
                    "plaintext_utf8": String::from_utf8_lossy(t3_pt),
                    "plaintext_hex": hex::encode(t3_pt),
                    "ciphertext_hex": hex::encode(&t3_ct)
                }
            ]
        },
        "noise_xx": {
            "pattern": NoisePattern::Xx.protocol_name(),
            "route_mode": RouteMode::DirectLan.as_str(),
            "prologue_hex": hex::encode(build_prologue(NoisePattern::Xx, RouteMode::DirectLan)),
            "msg1_wire_hex": hex::encode(&xx_m1),
            "msg2_wire_hex": hex::encode(&xx_m2),
            "msg3_wire_hex": hex::encode(&xx_m3),
            "handshake_hash_hex": hex::encode(xx_init_tr.handshake_hash),
            "host_sign_pub_hex": hex::encode(host_sign.public_key().0),
            "device_sign_pub_hex": hex::encode(device_sign.public_key().0),
            "sas_6digit": sas_code
        },
        "noise_ikpsk2": {
            "pattern": NoisePattern::Ikpsk2.protocol_name(),
            "route_mode": RouteMode::DirectWss.as_str(),
            "prologue_hex": hex::encode(build_prologue(NoisePattern::Ikpsk2, RouteMode::DirectWss)),
            "psk_hex": hex::encode(psk),
            "msg1_wire_hex": hex::encode(&psk_m1),
            "msg2_wire_hex": hex::encode(&psk_m2),
            "handshake_hash_hex": hex::encode(psk_tr.handshake_hash)
        },
        "fdbase_sig": {
            "ed25519_seed_hex": hex::encode(device_sign_seed),
            "ed25519_pub_hex": hex::encode(device_sign.public_key().0),
            "ed25519_pub_b64url": device_sign.public_key().to_b64url(),
            "method": sig_input.method,
            "authority": sig_input.authority,
            "path_and_query": sig_input.path_and_query,
            "timestamp": sig_ts,
            "nonce": sig_input.nonce,
            "body_utf8": "",
            "body_sha256_hex": sha256_hex(b""),
            "canonical_string": canonical,
            "signature_hex": hex::encode(raw_sig),
            "signature_b64url": encode_b64url(&raw_sig),
            "header_value": header_value
        },
        "relay_binary_frames": [
            {
                "kind": "data",
                "version": 1,
                "frame_type_byte": BinaryFrameType::Data as u8,
                "link_id": 42,
                "payload_utf8": String::from_utf8_lossy(data_payload),
                "payload_hex": hex::encode(data_payload),
                "encoded_hex": hex::encode(&data_encoded)
            },
            {
                "kind": "handshake",
                "version": 1,
                "frame_type_byte": BinaryFrameType::Handshake as u8,
                "link_id": 7,
                "payload_utf8": String::from_utf8_lossy(hs_payload),
                "payload_hex": hex::encode(hs_payload),
                "encoded_hex": hex::encode(&hs_encoded)
            }
        ],
        "mbox": {
            "host_dh_sk_hex": hex::encode(r_static_sk),
            "host_dh_pk_hex": hex::encode(r_static.public_key().0),
            "ephemeral_dh_sk_hex": hex::encode(mbox_eph_sk),
            "ephemeral_dh_pk_hex": hex::encode(mbox_eph.public_key().0),
            "device_sign_seed_hex": hex::encode(device_sign_seed),
            "device_sign_pk_hex": hex::encode(device_sign.public_key().0),
            "hkdf_info_utf8": "fdbase:mbox:v1:key",
            "hkdf_salt_layout": "ephemeral_x25519_pub(32B) || host_x25519_pub(32B)",
            "aad_utf8": String::from_utf8_lossy(&mbox_aad),
            "aad_hex": hex::encode(&mbox_aad),
            "plaintext_utf8": String::from_utf8_lossy(mbox_pt),
            "plaintext_hex": hex::encode(mbox_pt),
            "envelope": mbox_env
        }
    })
}

#[test]
fn golden_vectors_match_contract_fixture() {
    let generated = build_golden_vectors();
    let path = vectors_path();
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        let pretty = serde_json::to_string_pretty(&generated).expect("serialize vectors");
        std::fs::write(&path, format!("{pretty}\n")).expect("write vectors file");
    }

    let raw = std::fs::read_to_string(&path).expect("remote-channel-vectors.json must exist");
    let expected: Value = serde_json::from_str(&raw).expect("valid JSON vectors");
    assert_eq!(
        generated, expected,
        "golden vectors drifted from remote-channel-vectors.json"
    );

    // Re-verify mbox seal/open and tamper rejection directly from the loaded fixture.
    let host_dh_sk: [u8; 32] =
        hex::decode(expected["mbox"]["host_dh_sk_hex"].as_str().expect("sk"))
            .expect("hex")
            .try_into()
            .expect("32B");
    let host_dh = DhKeypair::from_secret_bytes(host_dh_sk);
    let dev_seed: [u8; 32] = hex::decode(
        expected["mbox"]["device_sign_seed_hex"]
            .as_str()
            .expect("seed"),
    )
    .expect("hex")
    .try_into()
    .expect("32B");
    let dev_sign = SigningKeypair::from_seed(dev_seed);
    let env: MboxEnvelope =
        serde_json::from_value(expected["mbox"]["envelope"].clone()).expect("envelope");

    let opened =
        open_mbox(&env, &host_dh, &dev_sign.public_key(), env.created_at + 10).expect("open mbox");
    assert_eq!(
        hex::encode(&opened),
        expected["mbox"]["plaintext_hex"].as_str().expect("pt")
    );

    // Tamper 1: modify ttl_sec (AAD mismatch -> DecryptFailed)
    let mut bad_ttl = env.clone();
    bad_ttl.ttl_sec = 3600;
    assert!(matches!(
        open_mbox(
            &bad_ttl,
            &host_dh,
            &dev_sign.public_key(),
            env.created_at + 10
        ),
        Err(ProtoError::DecryptFailed)
    ));

    // Tamper 2: wrong device signing pubkey -> InvalidSignature
    let rogue = SigningKeypair::from_seed(fixed_bytes(0xee));
    assert!(matches!(
        open_mbox(&env, &host_dh, &rogue.public_key(), env.created_at + 10),
        Err(ProtoError::InvalidSignature(_))
    ));

    // Tamper 3: expired envelope -> Protocol("mbox expired")
    assert!(matches!(
        open_mbox(
            &env,
            &host_dh,
            &dev_sign.public_key(),
            env.created_at + 86_401
        ),
        Err(ProtoError::Protocol(_))
    ));
}

#[test]
fn noise_prologue_downgrade_and_wrong_psk_fail() {
    let i_s = DhKeypair::from_secret_bytes(fixed_bytes(0x11));
    let r_s = DhKeypair::from_secret_bytes(fixed_bytes(0x31));

    // Mismatched route_mode prologue MUST fail authentication.
    let mut init = HandshakeState::new(
        NoisePattern::Ik,
        true,
        RouteMode::DirectLan,
        i_s.clone(),
        Some(r_s.public_key()),
    )
    .expect("init");
    let mut resp =
        HandshakeState::new(NoisePattern::Ik, false, RouteMode::Relay, r_s.clone(), None)
            .expect("resp");
    let m1 = init.write_message(b"hello").expect("m1");
    assert!(matches!(
        resp.read_message(&m1),
        Err(ProtoError::DecryptFailed)
    ));

    // IKpsk2 with mismatched PSK MUST fail msg2 decryption.
    let mut init_p = HandshakeState::new(
        NoisePattern::Ikpsk2,
        true,
        RouteMode::DirectWss,
        i_s,
        Some(r_s.public_key()),
    )
    .expect("init psk")
    .with_psk([0x11; 32]);
    let mut resp_p =
        HandshakeState::new(NoisePattern::Ikpsk2, false, RouteMode::DirectWss, r_s, None)
            .expect("resp psk")
            .with_psk([0x22; 32]);
    let pm1 = init_p.write_message(b"m1").expect("pm1");
    resp_p.read_message(&pm1).expect("read pm1");
    let pm2 = resp_p.write_message(b"m2").expect("pm2");
    assert!(matches!(
        init_p.read_message(&pm2),
        Err(ProtoError::DecryptFailed)
    ));
}

#[test]
fn dh_rejects_low_order_zero_point() {
    let kp = DhKeypair::from_secret_bytes(fixed_bytes(0x55));
    let zero_pub = DhPublicKey([0u8; 32]);
    assert!(matches!(
        kp.diffie_hellman(&zero_pub),
        Err(ProtoError::LowOrderDh)
    ));
}

#[test]
fn fdbase_sig_window_and_tamper_checks() {
    let kp = SigningKeypair::from_seed(fixed_bytes(0x77));
    let ts = 1_800_000_000_i64;
    let body = br#"{"action":"ping"}"#;
    let hdr = sign_request(
        &kp,
        &RequestSigInput {
            method: "POST",
            authority: "relay.fdbase.com",
            path_and_query: "/v1/test?a=1",
            timestamp: ts,
            nonce: "unique_nonce_1234",
            body,
        },
    )
    .expect("sign");

    // Exact boundary +/- 60s allowed.
    verify_request(
        &hdr,
        "POST",
        "relay.fdbase.com",
        "/v1/test?a=1",
        body,
        ts + 60,
    )
    .expect("+60s ok");
    verify_request(
        &hdr,
        "POST",
        "relay.fdbase.com",
        "/v1/test?a=1",
        body,
        ts - 60,
    )
    .expect("-60s ok");

    // +/- 61s rejected.
    assert!(matches!(
        verify_request(
            &hdr,
            "POST",
            "relay.fdbase.com",
            "/v1/test?a=1",
            body,
            ts + 61
        ),
        Err(ProtoError::TimestampOutOfWindow)
    ));
    assert!(matches!(
        verify_request(
            &hdr,
            "POST",
            "relay.fdbase.com",
            "/v1/test?a=1",
            body,
            ts - 61
        ),
        Err(ProtoError::TimestampOutOfWindow)
    ));

    // Tampered method / path / body rejected.
    assert!(verify_request(&hdr, "GET", "relay.fdbase.com", "/v1/test?a=1", body, ts).is_err());
    assert!(verify_request(&hdr, "POST", "relay.fdbase.com", "/v1/test?a=2", body, ts).is_err());
    assert!(verify_request(&hdr, "POST", "relay.fdbase.com", "/v1/test?a=1", b"{}", ts).is_err());
}

#[test]
fn relay_wire_binary_acl_and_version_floor() {
    // Binary frame validation
    assert!(matches!(
        decode_binary_frame(&[0x10, 0, 0, 1]),
        Err(ProtoError::Protocol(_))
    ));
    assert!(matches!(
        decode_binary_frame(&[0x20, 0, 0, 0, 1]),
        Err(ProtoError::Protocol(_))
    ));
    let oversized = vec![0u8; MAX_FRAME_PAYLOAD_BYTES + 1];
    assert!(matches!(
        encode_binary_frame(BinaryFrameType::Data, 1, &oversized),
        Err(ProtoError::PayloadTooLarge(_))
    ));
    let exact = encode_binary_frame(BinaryFrameType::Control, 99, b"ok").expect("encode");
    assert_eq!(exact.len(), BINARY_FRAME_HEADER_LEN + 2);
    let dec = decode_binary_frame(&exact).expect("decode");
    assert_eq!(dec.link_id, 99);
    assert_eq!(dec.frame_type, BinaryFrameType::Control);
    assert_eq!(dec.payload, b"ok");

    // SignedAcl verification & anti-rollback
    let host_kp = SigningKeypair::from_seed(fixed_bytes(0x91));
    let acl = SignedAcl::sign(&host_kp, "host-1", 5, 2_000_000_000, vec!["dev-a".into()]);
    acl.verify(&host_kp.public_key(), 1_900_000_000, 4)
        .expect("acl valid");
    assert!(matches!(
        acl.verify(&host_kp.public_key(), 1_900_000_000, 5),
        Err(ProtoError::Protocol(_))
    ));
    assert!(matches!(
        acl.verify(&host_kp.public_key(), 2_000_000_001, 4),
        Err(ProtoError::Protocol(_))
    ));
    let mut tampered_acl = acl.clone();
    tampered_acl.allowed_devices.push("evil".into());
    assert!(matches!(
        tampered_acl.verify(&host_kp.public_key(), 1_900_000_000, 4),
        Err(ProtoError::Protocol(_))
    ));

    // Version floor check
    check_version_floor(1, "1.2.0", 1, "1.0.0", "upgrade app").expect("compatible");
    assert!(matches!(
        check_version_floor(1, "0.9.5", 1, "1.0.0", "upgrade app"),
        Err(ProtoError::VersionTooOld(_))
    ));

    // Control JSON serialization round-trip
    let ctrl = RelayControl::Close {
        link_id: 12,
        reason: CloseReason::SlowConsumer,
    };
    let serialized = serde_json::to_string(&ctrl).expect("serialize");
    let parsed: RelayControl = serde_json::from_str(&serialized).expect("deserialize");
    assert_eq!(parsed, ctrl);
}

#[test]
fn priority_scheduler_preempts_low_chunks_and_bounds_size() {
    let mut sched: PrioritySendScheduler<&'static str> = PrioritySendScheduler::new(4, 512 * 1024);

    // Enqueue two low-priority chunks first, then high-priority approval & stop.
    sched
        .enqueue(SendPriority::Low, "chunk-1", 64 * 1024)
        .expect("low 1");
    sched
        .enqueue(SendPriority::Low, "chunk-2", 64 * 1024)
        .expect("low 2");
    sched
        .enqueue(SendPriority::High, "approval", 128)
        .expect("high 1");
    sched
        .enqueue(SendPriority::High, "stop", 64)
        .expect("high 2");

    // Queue full on 5th item.
    assert!(matches!(
        sched.enqueue(SendPriority::High, "extra", 16),
        Err(ProtoError::Protocol(_))
    ));

    // High preempts Low in FIFO order.
    assert_eq!(sched.dequeue(), Some((SendPriority::High, "approval")));
    assert_eq!(sched.dequeue(), Some((SendPriority::High, "stop")));
    assert_eq!(sched.dequeue(), Some((SendPriority::Low, "chunk-1")));
    assert_eq!(sched.dequeue(), Some((SendPriority::Low, "chunk-2")));
    assert_eq!(sched.dequeue(), None);
    assert_eq!(sched.queued_bytes(), 0);

    // Low chunk > 256 KiB rejected.
    assert!(matches!(
        sched.enqueue(SendPriority::Low, "too-big", MAX_FRAME_PAYLOAD_BYTES + 1),
        Err(ProtoError::PayloadTooLarge(_))
    ));
}
