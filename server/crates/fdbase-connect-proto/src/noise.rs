use crate::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(usize)]
pub enum NoisePattern {
    Ik = 0,
    Xx = 1,
    Ikpsk2 = 2,
}
impl NoisePattern {
    pub const fn protocol_name(self) -> &'static str {
        const N: [&str; 3] = [
            "Noise_IK_25519_AESGCM_SHA256",
            "Noise_XX_25519_AESGCM_SHA256",
            "Noise_IKpsk2_25519_AESGCM_SHA256",
        ];
        N[self as usize]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(usize)]
pub enum RouteMode {
    DirectLan = 0,
    DirectTailscale = 1,
    DirectWss = 2,
    Relay = 3,
}
impl RouteMode {
    pub const fn as_str(self) -> &'static str {
        const S: [&str; 4] = ["direct_lan", "direct_tailscale", "direct_wss", "relay"];
        S[self as usize]
    }
}

const SCHED: [&[&[u8]]; 3] = [
    &[b"eXsZ", b"eEY"],
    &[b"e", b"eEsX", b"sY"],
    &[b"eXsZ", b"eEYp"],
];

pub fn check_version_floor(p: u16, v: &str, mp: u16, mv: &str, hint: &str) -> Result<()> {
    let sv = |s: &str| -> Result<[u32; 3]> {
        let a = s.split(['-', '+']).next().unwrap_or("");
        let nums: Vec<u32> = a.split('.').filter_map(|x| x.parse().ok()).collect();
        nums.try_into().map_err(|_| ProtoError::Protocol("semver"))
    };
    if p < mp || sv(v)? < sv(mv)? {
        return Err(ProtoError::VersionTooOld(format!(
            "v{p}/{v} < v{mp}/{mv} ({hint})"
        )));
    }
    Ok(())
}
pub fn build_prologue(pat: NoisePattern, route: RouteMode) -> Vec<u8> {
    [
        PROLOGUE_PREFIX,
        pat.protocol_name().as_bytes(),
        route.as_str().as_bytes(),
    ]
    .concat()
}
pub fn derive_sas_6digit(h: &[u8; 32], host: &SigningPublicKey, dev: &SigningPublicKey) -> String {
    let d = Sha256::digest([b"fdbase:sas:v1".as_slice(), h, &host.0, &dev.0].concat());
    format!(
        "{:06}",
        u32::from_be_bytes([d[0], d[1], d[2], d[3]]) % 1_000_000
    )
}

pub struct CipherState {
    pub key: Option<[u8; 32]>,
    pub nonce: u64,
}
impl Drop for CipherState {
    fn drop(&mut self) {
        if let Some(ref mut k) = self.key {
            k.zeroize();
        }
    }
}
impl CipherState {
    fn new(key: Option<[u8; 32]>) -> Self {
        Self { key, nonce: 0 }
    }
    pub fn crypt(&mut self, ad: &[u8], data: &[u8], enc: bool) -> Result<Vec<u8>> {
        let Some(k) = self.key else {
            return Ok(data.to_vec());
        };
        if self.nonce == u64::MAX {
            return Err(ProtoError::Protocol("nonce"));
        }
        let mut n = [0u8; 12];
        n[4..12].copy_from_slice(&self.nonce.to_be_bytes());
        let out = aead_gcm(&k, &n, ad, data, enc)?;
        self.nonce += 1;
        Ok(out)
    }
}

fn noise_hkdf(ck: &[u8; 32], ikm: &[u8]) -> Result<([u8; 32], [u8; 32], [u8; 32])> {
    let hm = |k: &[u8], d: &[u8]| -> Result<[u8; 32]> {
        let mut m =
            <Hmac<Sha256> as Mac>::new_from_slice(k).map_err(|_| ProtoError::Protocol("h"))?;
        m.update(d);
        Ok(m.finalize().into_bytes().into())
    };
    let tk = hm(ck, ikm)?;
    let o1 = hm(&tk, &[1])?;
    let o2 = hm(&tk, &[&o1[..], &[2]].concat())?;
    Ok((o1, o2, hm(&tk, &[&o2[..], &[3]].concat())?))
}

pub struct TransportState {
    pub tx: CipherState,
    pub rx: CipherState,
    pub handshake_hash: [u8; 32],
    pub remote_static: DhPublicKey,
}
impl TransportState {
    pub fn encrypt(&mut self, ad: &[u8], pt: &[u8]) -> Result<Vec<u8>> {
        self.tx.crypt(ad, pt, true)
    }
    pub fn decrypt(&mut self, ad: &[u8], ct: &[u8]) -> Result<Vec<u8>> {
        self.rx.crypt(ad, ct, false)
    }
}

type OptKeys = (
    Option<DhKeypair>,
    Option<DhPublicKey>,
    Option<DhPublicKey>,
    Option<[u8; 32]>,
);

/// Deterministic Noise Rev 34 handshake state machine (`IK`, `XX`, `IKpsk2`).
pub struct HandshakeState {
    pat: NoisePattern,
    init: bool,
    step: usize,
    cipher: CipherState,
    ck: [u8; 32],
    h: [u8; 32],
    s: DhKeypair,
    k: OptKeys,
}
impl Drop for HandshakeState {
    fn drop(&mut self) {
        self.ck.zeroize();
        if let Some(ref mut p) = self.k.3 {
            p.zeroize();
        }
    }
}
impl HandshakeState {
    pub fn new(
        pat: NoisePattern,
        init: bool,
        r: RouteMode,
        s: DhKeypair,
        rs: Option<DhPublicKey>,
    ) -> Result<Self> {
        let nm = pat.protocol_name().as_bytes();
        let h: [u8; 32] = if nm.len() <= 32 {
            std::array::from_fn(|i| *nm.get(i).unwrap_or(&0))
        } else {
            Sha256::digest(nm).into()
        };
        let mut st = Self {
            pat,
            init,
            step: 0,
            cipher: CipherState::new(None),
            ck: h,
            h,
            s,
            k: (None, rs, None, None),
        };
        st.mh(&build_prologue(pat, r));
        if pat != NoisePattern::Xx {
            let pre = if init {
                st.k.1.ok_or(ProtoError::Protocol("rs"))?
            } else {
                st.s.public_key()
            };
            st.mh(&pre.0);
        }
        Ok(st)
    }
    pub fn with_ephemeral(mut self, e: DhKeypair) -> Self {
        self.k.0 = Some(e);
        self
    }
    pub fn with_psk(mut self, psk: [u8; 32]) -> Self {
        self.k.3 = Some(psk);
        self
    }
    fn mh(&mut self, data: &[u8]) {
        self.h = Sha256::digest([&self.h[..], data].concat()).into();
    }
    fn mk(&mut self, ikm: &[u8], hash: bool) -> Result<()> {
        let (ck, o2, o3) = noise_hkdf(&self.ck, ikm)?;
        self.ck = ck;
        let k = if hash {
            self.mh(&o2);
            o3
        } else {
            o2
        };
        self.cipher = CipherState::new(Some(k));
        Ok(())
    }
    fn ch(&mut self, data: &[u8], enc: bool) -> Result<Vec<u8>> {
        let out = self.cipher.crypt(&self.h, data, enc)?;
        self.mh(if enc { &out } else { data });
        Ok(out)
    }
    fn step_msg(&mut self, wr: bool, mut d: &[u8]) -> Result<Vec<u8>> {
        let (err, sched) = (ProtoError::Protocol, SCHED[self.pat as usize]);
        if self.step >= sched.len() || ((self.step % 2 == 0) == self.init) != wr {
            return Err(err("turn"));
        }
        let mut out = Vec::new();
        for &tok in sched[self.step] {
            match (tok, wr) {
                (b'e', true) => {
                    let e = self
                        .k
                        .0
                        .get_or_insert_with(DhKeypair::generate)
                        .public_key();
                    out.extend_from_slice(&e.0);
                    self.mh(&e.0);
                }
                (b'e', false) => {
                    let (h, t) = d.split_at_checked(32).ok_or(err("e"))?;
                    let re = DhPublicKey::from_slice(h)?;
                    self.mh(&re.0);
                    (self.k.2, d) = (Some(re), t);
                }
                (b's', true) => out.extend_from_slice(&self.ch(&self.s.public_key().0, true)?),
                (b's', false) => {
                    let n = if self.cipher.key.is_some() { 48 } else { 32 };
                    let (h, t) = d.split_at_checked(n).ok_or(err("s"))?;
                    (self.k.1, d) = (Some(DhPublicKey::from_slice(&self.ch(h, false)?)?), t);
                }
                (b'p', _) => self.mk(&self.k.3.ok_or(err("psk"))?, true)?,
                (dh, _) => {
                    let (sk, pk) = match (dh, self.init) {
                        (b'E', _) => (self.k.0.as_ref(), self.k.2),
                        (b'X', true) | (b'Y', false) => (self.k.0.as_ref(), self.k.1),
                        (b'X', false) | (b'Y', true) => (Some(&self.s), self.k.2),
                        (b'Z', _) => (Some(&self.s), self.k.1),
                        _ => return Err(err("dh")),
                    };
                    let ss = sk.ok_or(err("sk"))?.diffie_hellman(&pk.ok_or(err("pk"))?)?;
                    self.mk(&ss, false)?;
                }
            }
        }
        let tail = self.ch(d, wr)?;
        self.step += 1;
        Ok(if wr { [out, tail].concat() } else { tail })
    }
    pub fn write_message(&mut self, payload: &[u8]) -> Result<Vec<u8>> {
        self.step_msg(true, payload)
    }
    pub fn read_message(&mut self, msg: &[u8]) -> Result<Vec<u8>> {
        self.step_msg(false, msg)
    }
    pub fn into_transport(self) -> Result<TransportState> {
        let ep = ProtoError::Protocol;
        if self.step < SCHED[self.pat as usize].len() {
            return Err(ep("incomplete"));
        }
        let remote_static = self.k.1.ok_or(ep("rs"))?;
        let (k1, k2, _) = noise_hkdf(&self.ck, b"")?;
        let (a, b) = if self.init { (k1, k2) } else { (k2, k1) };
        let (tx, rx) = (CipherState::new(Some(a)), CipherState::new(Some(b)));
        Ok(TransportState {
            tx,
            rx,
            handshake_hash: self.h,
            remote_static,
        })
    }
}
