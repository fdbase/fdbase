use base64::engine::general_purpose::STANDARD;
use chrono::Utc;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use serde_json::json;

use super::*;

const TEST_EC_PKCS8_DER_B64: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgn6Ns2/VYGbEuQ2DunlCovLSTcTioux76GZOSPqrjgHihRANCAARaPcBpjtPMJtjdeqABVUTjW6E9ypEunjNEZLG+4AhlN551Acq4wAYzmcq+2/1M7AGH426p4AVejl154jvOM+Zd";
const TEST_EC_JWK_X: &str = "Wj3AaY7TzCbY3XqgAVVE41uhPcqRLp4zRGSxvuAIZTc";
const TEST_EC_JWK_Y: &str = "nnUByrjABjOZyr7b_UzsAYfjbqngBV6OXXniO84z5l0";

fn ec_jwk(kid: Option<&str>, key_use: Option<&str>, alg: Option<&str>) -> JwkKey {
    JwkKey {
        kid: kid.map(str::to_string),
        kty: "EC".to_string(),
        key_use: key_use.map(str::to_string),
        alg: alg.map(str::to_string),
        n: None,
        e: None,
        x: Some(TEST_EC_JWK_X.to_string()),
        y: Some(TEST_EC_JWK_Y.to_string()),
    }
}

#[test]
fn oidc_jwks_enforces_strict_kid_use_sig_and_forbids_hs256()
-> Result<(), Box<dyn std::error::Error>> {
    let jwks_multi = JwksDocument {
        keys: vec![
            ec_jwk(Some("k1"), Some("sig"), Some("ES256")),
            ec_jwk(Some("k2"), Some("sig"), Some("ES256")),
        ],
    };
    let jwks_enc = JwksDocument {
        keys: vec![ec_jwk(Some("k1"), Some("enc"), Some("ES256"))],
    };
    let jwks_wrong_kid = JwksDocument {
        keys: vec![ec_jwk(Some("k-other"), Some("sig"), Some("ES256"))],
    };

    // HS256 rejected outright.
    assert!(matches!(
        select_jwk_decoding_key(&jwks_multi, Algorithm::HS256, Some("k1")),
        Err(AppError::Unauthorized(_))
    ));
    // use="enc" rejected even with matching kid.
    assert!(matches!(
        select_jwk_decoding_key(&jwks_enc, Algorithm::ES256, Some("k1")),
        Err(AppError::Unauthorized(_))
    ));
    // Mismatched kid rejected (no fallback to another key of same kty).
    assert!(matches!(
        select_jwk_decoding_key(&jwks_wrong_kid, Algorithm::ES256, Some("k1")),
        Err(AppError::Unauthorized(_))
    ));
    // Omitted kid rejected when multiple signing keys exist.
    assert!(matches!(
        select_jwk_decoding_key(&jwks_multi, Algorithm::ES256, None),
        Err(AppError::Unauthorized(_))
    ));

    // Exact kid + use="sig" verifies a real ES256 token.
    let key = select_jwk_decoding_key(&jwks_multi, Algorithm::ES256, Some("k1"))?;
    let der = STANDARD.decode(TEST_EC_PKCS8_DER_B64)?;
    let mut header = Header::new(Algorithm::ES256);
    header.kid = Some("k1".to_string());
    let claims = json!({
        "iss": "https://idp.example.com",
        "sub": "user-1",
        "aud": "client-1",
        "nonce": "nonce-1",
        "exp": (Utc::now() + chrono::Duration::hours(1)).timestamp(),
        "email": "alice@example.com",
        "email_verified": true,
    });
    let token = encode(&header, &claims, &EncodingKey::from_ec_der(&der))?;
    let mut val = Validation::new(Algorithm::ES256);
    val.validate_aud = false;
    let decoded = decode::<IdTokenClaims>(&token, &key, &val)?;
    assert_eq!(decoded.claims.sub.as_deref(), Some("user-1"));
    assert_eq!(decoded.claims.email_verified, Some(true));
    Ok(())
}
