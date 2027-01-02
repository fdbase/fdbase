use crate::*;

#[derive(Debug, Clone, Copy)]
pub struct RequestSigInput<'a> {
    pub method: &'a str,
    pub authority: &'a str,
    pub path_and_query: &'a str,
    pub timestamp: i64,
    pub nonce: &'a str,
    pub body: &'a [u8],
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRequestSig {
    pub public_key: SigningPublicKey,
    pub timestamp: i64,
    pub nonce: String,
}

pub fn canonical_request_string(i: &RequestSigInput<'_>) -> String {
    let (m, a) = (
        i.method.to_ascii_uppercase(),
        i.authority.to_ascii_lowercase(),
    );
    let (pq, ts, n, h) = (i.path_and_query, i.timestamp, i.nonce, sha256_hex(i.body));
    format!("fdbase-sig-v1\n{m}\n{a}\n{pq}\n{ts}\n{n}\n{h}")
}
fn valid_nonce(n: &str) -> bool {
    (8..=128).contains(&n.len())
        && n.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
pub fn sign_request(kp: &SigningKeypair, i: &RequestSigInput<'_>) -> Result<String> {
    if !valid_nonce(i.nonce) {
        return Err(ProtoError::InvalidSignature("nonce"));
    }
    let (pk, ts, n) = (kp.public_key().to_b64url(), i.timestamp, i.nonce);
    let s = encode_b64url(&kp.sign(canonical_request_string(i).as_bytes()));
    Ok(format!("v=1,pk={pk},ts={ts},nonce={n},sig={s}"))
}
pub fn verify_request(
    h: &str,
    method: &str,
    authority: &str,
    path_and_query: &str,
    body: &[u8],
    now: i64,
) -> Result<VerifiedRequestSig> {
    let bad = ProtoError::InvalidSignature;
    let kv: HashMap<_, _> = h
        .split(',')
        .filter_map(|p| p.split_once('='))
        .map(|(k, v)| (k.trim(), v.trim()))
        .collect();
    let [Some("1"), Some(pk), Some(ts), Some(nonce), Some(s)] =
        ["v", "pk", "ts", "nonce", "sig"].map(|k| kv.get(k).copied())
    else {
        return Err(bad("hdr"));
    };
    if kv.len() != 5 || !valid_nonce(nonce) {
        return Err(bad("hdr"));
    }
    let public_key = SigningPublicKey::from_b64url(pk)?;
    let timestamp: i64 = ts.parse().map_err(|_| bad("ts"))?;
    if (now - timestamp).abs() > MAX_CLOCK_SKEW_SECS {
        return Err(ProtoError::TimestampOutOfWindow);
    }
    let sig: [u8; 64] = decode_b64url(s)?.try_into().map_err(|_| bad("sig"))?;
    let i = RequestSigInput {
        method,
        authority,
        path_and_query,
        timestamp,
        nonce,
        body,
    };
    public_key.verify(canonical_request_string(&i).as_bytes(), &sig)?;
    Ok(VerifiedRequestSig {
        public_key,
        timestamp,
        nonce: nonce.into(),
    })
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BinaryFrameType {
    Data = 0x10,
    Handshake = 0x11,
    Control = 0x12,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryFrame {
    pub frame_type: BinaryFrameType,
    pub link_id: u32,
    pub payload: Vec<u8>,
}
pub fn encode_binary_frame(ft: BinaryFrameType, lid: u32, data: &[u8]) -> Result<Vec<u8>> {
    if data.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err(ProtoError::PayloadTooLarge(data.len()));
    }
    Ok([&[ft as u8], &lid.to_be_bytes()[..], data].concat())
}
pub fn decode_binary_frame(b: &[u8]) -> Result<BinaryFrame> {
    let (h, p) = b.split_at_checked(5).ok_or(ProtoError::Protocol("short"))?;
    if p.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err(ProtoError::PayloadTooLarge(p.len()));
    }
    let frame_type = match h[0] {
        0x10 => BinaryFrameType::Data,
        0x11 => BinaryFrameType::Handshake,
        0x12 => BinaryFrameType::Control,
        _ => return Err(ProtoError::Protocol("type")),
    };
    Ok(BinaryFrame {
        frame_type,
        link_id: u32::from_be_bytes([h[1], h[2], h[3], h[4]]),
        payload: p.to_vec(),
    })
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseReason {
    Normal,
    SlowConsumer,
    AclRevoked,
    HostOffline,
    HostReplaced,
    ProtocolError,
    Timeout,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedAcl {
    pub host_id: String,
    pub ver: u64,
    pub expires_at: i64,
    pub allowed_devices: Vec<String>,
    pub sig: String,
}
impl SignedAcl {
    fn canonical(&self) -> Vec<u8> {
        let (h, v, e, d) = (
            &self.host_id,
            self.ver,
            self.expires_at,
            self.allowed_devices.join(","),
        );
        format!("fdbase-acl-v1\n{h}\n{v}\n{e}\n{d}").into_bytes()
    }
    pub fn sign(k: &SigningKeypair, host: &str, ver: u64, exp: i64, devs: Vec<String>) -> Self {
        let mut a = Self {
            host_id: host.into(),
            ver,
            expires_at: exp,
            allowed_devices: devs,
            sig: String::new(),
        };
        a.sig = encode_b64url(&k.sign(&a.canonical()));
        a
    }
    pub fn verify(&self, pk: &SigningPublicKey, now: i64, min: u64) -> Result<()> {
        let ep = ProtoError::Protocol;
        if self.ver <= min || self.expires_at <= now {
            return Err(ep("acl stale"));
        }
        let sig: [u8; 64] = decode_b64url(&self.sig)?
            .try_into()
            .map_err(|_| ep("acl sig"))?;
        pk.verify(&self.canonical(), &sig)
            .map_err(|_| ep("acl verify"))
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MboxEnvelope {
    pub version: u8,
    pub host_id: String,
    pub device_id: String,
    pub client_nonce: String,
    pub created_at: i64,
    pub ttl_sec: u32,
    pub ephemeral_x25519_pub: String,
    pub ciphertext: String,
}
pub fn build_mbox_aad(h: &str, d: &str, n: &str, ts: i64, ttl: u32) -> Vec<u8> {
    format!("fdbase:mbox:v1|{h}|{d}|{n}|{ts}|{ttl}").into_bytes()
}
fn mbox_aead(
    mut ss: [u8; 32],
    pks: (&DhPublicKey, &DhPublicKey),
    aad: &[u8],
    data: &[u8],
    enc: bool,
) -> Result<Vec<u8>> {
    let (mut okm, salt) = ([0u8; 44], [&pks.0.0[..], &pks.1.0[..]].concat());
    Hkdf::<Sha256>::new(Some(&salt), &ss)
        .expand(b"fdbase:mbox:v1:key", &mut okm)
        .map_err(|_| ProtoError::Protocol("hkdf"))?;
    ss.zeroize();
    let (mut k, mut n) = ([0u8; 32], [0u8; 12]);
    k.copy_from_slice(&okm[..32]);
    n.copy_from_slice(&okm[32..44]);
    okm.zeroize();
    let res = aead_gcm(&k, &n, aad, data, enc);
    k.zeroize();
    res
}
pub fn seal_mbox(
    meta: (&str, &str, &str, i64, u32),
    hd: &DhPublicKey,
    dev: &SigningKeypair,
    eph: Option<&DhKeypair>,
    pt: &[u8],
) -> Result<MboxEnvelope> {
    let (h, d, cn, created_at, ttl_sec) = meta;
    if !(1..=MBOX_MAX_TTL_SECS).contains(&ttl_sec) || cn.is_empty() {
        return Err(ProtoError::Protocol("mbox meta"));
    }
    if pt.len() + 80 > MAX_FRAME_PAYLOAD_BYTES {
        return Err(ProtoError::PayloadTooLarge(pt.len() + 80));
    }
    let eph = eph.cloned().unwrap_or_else(DhKeypair::generate);
    let aad = build_mbox_aad(h, d, cn, created_at, ttl_sec);
    let dig: [u8; 32] = Sha256::digest([&aad[..], b"|", pt].concat()).into();
    let inner = [dev.sign(&dig).as_slice(), pt].concat();
    let ct = mbox_aead(
        eph.diffie_hellman(hd)?,
        (&eph.public_key(), hd),
        &aad,
        &inner,
        true,
    )?;
    let (ephemeral_x25519_pub, ciphertext) = (eph.public_key().to_b64url(), encode_b64url(&ct));
    Ok(MboxEnvelope {
        version: MBOX_VERSION,
        host_id: h.into(),
        device_id: d.into(),
        client_nonce: cn.into(),
        created_at,
        ttl_sec,
        ephemeral_x25519_pub,
        ciphertext,
    })
}
pub fn open_mbox(
    e: &MboxEnvelope,
    hd: &DhKeypair,
    dev: &SigningPublicKey,
    now: i64,
) -> Result<Vec<u8>> {
    let (ep, exp) = (
        ProtoError::Protocol,
        e.created_at.saturating_add(i64::from(e.ttl_sec)),
    );
    if e.version != MBOX_VERSION || !(1..=MBOX_MAX_TTL_SECS).contains(&e.ttl_sec) || now > exp {
        return Err(ep("mbox expired"));
    }
    let (eph, ct) = (
        DhPublicKey::from_b64url(&e.ephemeral_x25519_pub)?,
        decode_b64url(&e.ciphertext)?,
    );
    let aad = build_mbox_aad(
        &e.host_id,
        &e.device_id,
        &e.client_nonce,
        e.created_at,
        e.ttl_sec,
    );
    let inner = mbox_aead(
        hd.diffie_hellman(&eph)?,
        (&eph, &hd.public_key()),
        &aad,
        &ct,
        false,
    )?;
    let (sb, pt) = inner.split_at_checked(64).ok_or(ep("mbox sig"))?;
    let dig: [u8; 32] = Sha256::digest([&aad[..], b"|", pt].concat()).into();
    dev.verify(&dig, &sb.try_into().map_err(|_| ep("mbox sig"))?)?;
    Ok(pt.to_vec())
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RelayControl {
    Register {
        host_id: String,
        host_sign_pub: String,
        protocol_version: u16,
        host_version: String,
        session_epoch: u64,
    },
    Acl {
        acl: SignedAcl,
    },
    Ready {
        relay_id: String,
        protocol_version: u16,
        min_client_version: String,
        min_host_version: String,
        session_epoch: u64,
        replaced_previous: bool,
    },
    Presence {
        host_id: String,
        online: bool,
        session_epoch: u64,
        active_links: u32,
    },
    Open {
        link_id: u32,
        device_pub: String,
        protocol_version: u16,
        client_version: String,
    },
    Close {
        link_id: u32,
        reason: CloseReason,
    },
    Drain {
        reason: String,
        retry_after_ms: u64,
        alternate_relay_url: Option<String>,
    },
    #[serde(rename = "mbox.put")]
    MboxPut {
        envelope: MboxEnvelope,
    },
    #[serde(rename = "mbox.put_ack")]
    MboxPutAck {
        client_nonce: String,
        accepted: bool,
        duplicate: bool,
    },
    #[serde(rename = "mbox.pull")]
    MboxPull {
        max_items: Option<u32>,
    },
    #[serde(rename = "mbox.deliver")]
    MboxDeliver {
        items: Vec<MboxEnvelope>,
    },
    #[serde(rename = "mbox.ack")]
    MboxAck {
        client_nonces: Vec<String>,
    },
    Ping {
        ts_ms: i64,
    },
    Pong {
        ts_ms: i64,
    },
    Error {
        code: String,
        message: String,
        min_version: Option<String>,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendPriority {
    High = 0,
    Low = 1,
}
#[derive(Debug)]
pub struct PrioritySendScheduler<T> {
    q: [VecDeque<(T, usize)>; 2],
    max_f: usize,
    max_b: usize,
    bytes: usize,
}
impl<T> PrioritySendScheduler<T> {
    pub fn new(max_f: usize, max_b: usize) -> Self {
        Self {
            q: [VecDeque::new(), VecDeque::new()],
            max_f,
            max_b,
            bytes: 0,
        }
    }
    pub fn enqueue(&mut self, p: SendPriority, item: T, b: usize) -> Result<()> {
        if p == SendPriority::Low && b > MAX_FRAME_PAYLOAD_BYTES {
            return Err(ProtoError::PayloadTooLarge(b));
        }
        if self.q[0].len() + self.q[1].len() >= self.max_f || self.bytes + b > self.max_b {
            return Err(ProtoError::Protocol("queue full"));
        }
        self.q[p as usize].push_back((item, b));
        self.bytes += b;
        Ok(())
    }
    pub fn dequeue(&mut self) -> Option<(SendPriority, T)> {
        let (p, (item, sz)) = self.q[0]
            .pop_front()
            .map(|v| (SendPriority::High, v))
            .or_else(|| self.q[1].pop_front().map(|v| (SendPriority::Low, v)))?;
        self.bytes = self.bytes.saturating_sub(sz);
        Some((p, item))
    }
    pub fn queued_bytes(&self) -> usize {
        self.bytes
    }
}
