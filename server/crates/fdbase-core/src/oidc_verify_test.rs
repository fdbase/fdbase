use super::*;

#[test]
fn oidc_requires_email_verified_true_and_matching_userinfo_sub()
-> Result<(), Box<dyn std::error::Error>> {
    let unverified = ClaimSource {
        sub: Some("sub-123"),
        email: Some("owner@example.com"),
        email_verified: Some(false),
        name: Some("Owner"),
    };
    assert!(matches!(
        extract_verified_identity(&unverified, None),
        Err(AppError::Unauthorized(_))
    ));
    let missing_flag = ClaimSource {
        email_verified: None,
        ..unverified
    };
    assert!(matches!(
        extract_verified_identity(&missing_flag, None),
        Err(AppError::Unauthorized(_))
    ));
    let no_email_id = ClaimSource {
        sub: Some("sub-123"),
        email: None,
        email_verified: None,
        name: None,
    };
    let bad_ui = ClaimSource {
        sub: Some("sub-other"),
        email: Some("owner@example.com"),
        email_verified: Some(true),
        name: None,
    };
    assert!(matches!(
        extract_verified_identity(&no_email_id, Some(&bad_ui)),
        Err(AppError::Unauthorized(_))
    ));

    let valid = ClaimSource {
        sub: Some("sub-123"),
        email: Some("Alice@Example.com"),
        email_verified: Some(true),
        name: Some("Alice"),
    };
    let identity = extract_verified_identity(&valid, None)?;
    assert_eq!(identity.subject, "sub-123");
    assert_eq!(identity.email, "alice@example.com");
    Ok(())
}

#[test]
fn oidc_redirect_uri_locked_to_configured_origin_allowlist()
-> Result<(), Box<dyn std::error::Error>> {
    assert!(
        validate_redirect_uri_allowlisted("http://localhost:5173/auth/oidc/callback", &[]).is_ok()
    );
    assert!(
        validate_redirect_uri_allowlisted("http://127.0.0.1:8080/auth/oidc/callback", &[]).is_ok()
    );
    assert!(matches!(
        validate_redirect_uri_allowlisted("https://evil.example/steal-code", &[]),
        Err(AppError::BadRequest(_))
    ));

    let allowed = vec!["https://app.fdbase.example".to_string()];
    assert!(
        validate_redirect_uri_allowlisted(
            "https://app.fdbase.example/auth/oidc/callback",
            &allowed
        )
        .is_ok()
    );
    for blocked in [
        "https://evil.example/auth/oidc/callback",
        "https://app.fdbase.example.evil.com/auth/oidc/callback",
        "http://app.fdbase.example/auth/oidc/callback",
        "http://localhost:5173/auth/oidc/callback",
        "https://user:pass@app.fdbase.example/auth/oidc/callback",
        "https://app.fdbase.example/auth/oidc/callback#frag",
    ] {
        assert!(
            matches!(
                validate_redirect_uri_allowlisted(blocked, &allowed),
                Err(AppError::BadRequest(_))
            ),
            "expected redirect_uri '{blocked}' to be rejected"
        );
    }
    Ok(())
}
