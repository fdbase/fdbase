//! Apache-2.0 FDBase remote connection protocol crate (`ADR-0009`).
use std::collections::{HashMap, VecDeque};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};
use zeroize::Zeroize;

pub type Result<T> = std::result::Result<T, ProtoError>;
pub const PROTOCOL_VERSION: u16 = 1;
pub const MIN_CLIENT_VERSION: &str = "1.0.0";
pub const MIN_HOST_VERSION: &str = "1.0.0";
pub const PROLOGUE_PREFIX: &[u8] = b"fdbase-e2ee-v1";
pub const FDBASE_SIG_HEADER: &str = "FDBase-Sig";
pub const FDBASE_RELAY_TOKEN_HEADER: &str = "FDBase-Relay-Token";
pub const MAX_CLOCK_SKEW_SECS: i64 = 60;
pub const RELAY_WIRE_VERSION: u8 = 1;
pub const BINARY_FRAME_HEADER_LEN: usize = 5;
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 256 * 1024;
pub const MBOX_VERSION: u8 = 1;
pub const MBOX_MAX_TTL_SECS: u32 = 86_400;
#[derive(Debug, Error)]
pub enum ProtoError {
    #[error("low-order X25519 DH rejected")]
    LowOrderDh,
    #[error("aead decrypt/auth failed")]
    DecryptFailed,
    #[error("signature: {0}")]
    InvalidSignature(&'static str),
    #[error("timestamp outside +/-60s window")]
    TimestampOutOfWindow,
    #[error("version too old: {0}")]
    VersionTooOld(String),
    #[error("payload exceeds max ({0})")]
    PayloadTooLarge(usize),
    #[error("protocol: {0}")]
    Protocol(&'static str),
}

fn gen_secret<T>(f: impl FnOnce([u8; 32]) -> T) -> T {
    let mut b: [u8; 32] = rand::rngs::OsRng.r#gen();
    let out = f(b);
    b.zeroize();
    out
}
fn aead_gcm(k: &[u8; 32], n: &[u8; 12], aad: &[u8], msg: &[u8], enc: bool) -> Result<Vec<u8>> {
    let c = Aes256Gcm::new_from_slice(k).map_err(|_| ProtoError::Protocol("key"))?;
    let (nv, p) = (Nonce::from_slice(n), Payload { msg, aad });
    if enc {
        c.encrypt(nv, p).map_err(|_| ProtoError::Protocol("enc"))
    } else {
        c.decrypt(nv, p).map_err(|_| ProtoError::DecryptFailed)
    }
}
pub fn encode_b64url(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}
pub fn decode_b64url(s: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|_| ProtoError::Protocol("b64"))
}
pub fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}
/// Ed25519 signing keypair (strictly separated from X25519 DH keys).
#[derive(Clone)]
pub struct SigningKeypair(SigningKey);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SigningPublicKey(pub [u8; 32]);
/// X25519 DH keypair (strictly separated from Ed25519 signing keys).
#[derive(Clone)]
pub struct DhKeypair(StaticSecret);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DhPublicKey(pub [u8; 32]);

impl SigningKeypair {
    pub fn generate() -> Self {
        gen_secret(Self::from_seed)
    }
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self(SigningKey::from_bytes(&seed))
    }
    pub fn public_key(&self) -> SigningPublicKey {
        SigningPublicKey(self.0.verifying_key().to_bytes())
    }
    pub fn sign(&self, msg: &[u8]) -> [u8; 64] {
        self.0.sign(msg).to_bytes()
    }
}
impl SigningPublicKey {
    pub fn from_b64url(s: &str) -> Result<Self> {
        let a: [u8; 32] = decode_b64url(s)?
            .try_into()
            .map_err(|_| ProtoError::Protocol("32B"))?;
        VerifyingKey::from_bytes(&a).map_err(|_| ProtoError::Protocol("ed"))?;
        Ok(Self(a))
    }
    pub fn to_b64url(&self) -> String {
        encode_b64url(&self.0)
    }
    pub fn verify(&self, msg: &[u8], sig: &[u8; 64]) -> Result<()> {
        let vk = VerifyingKey::from_bytes(&self.0).map_err(|_| ProtoError::Protocol("ed"))?;
        vk.verify(msg, &Signature::from_bytes(sig))
            .map_err(|_| ProtoError::InvalidSignature("ed"))
    }
}
impl DhKeypair {
    pub fn generate() -> Self {
        gen_secret(Self::from_secret_bytes)
    }
    pub fn from_secret_bytes(b: [u8; 32]) -> Self {
        Self(StaticSecret::from(b))
    }
    pub fn public_key(&self) -> DhPublicKey {
        DhPublicKey(X25519PublicKey::from(&self.0).to_bytes())
    }
    pub fn diffie_hellman(&self, peer: &DhPublicKey) -> Result<[u8; 32]> {
        let ss = self.0.diffie_hellman(&X25519PublicKey::from(peer.0));
        ss.was_contributory()
            .then(|| ss.to_bytes())
            .ok_or(ProtoError::LowOrderDh)
    }
}
impl DhPublicKey {
    pub fn from_slice(s: &[u8]) -> Result<Self> {
        Ok(Self(s.try_into().map_err(|_| ProtoError::Protocol("x"))?))
    }
    pub fn from_b64url(s: &str) -> Result<Self> {
        Self::from_slice(&decode_b64url(s)?)
    }
    pub fn to_b64url(&self) -> String {
        encode_b64url(&self.0)
    }
}
pub mod noise;
pub mod wire;
pub use noise::*;
pub use wire::*;
