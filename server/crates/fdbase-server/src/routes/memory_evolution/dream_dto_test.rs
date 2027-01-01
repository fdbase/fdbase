use super::*;

#[test]
fn team_space_rejects_client_downgrade_to_personal_private_with_forbidden()
-> Result<(), Box<dyn std::error::Error>> {
    assert!(matches!(
        parse_governance_tier(Some("personal_private"), 2),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        parse_governance_tier(Some("personal"), 5),
        Err(AppError::Forbidden(_))
    ));
    assert_eq!(
        parse_governance_tier(None, 2)?,
        SpaceGovernanceTier::TeamShared
    );
    assert_eq!(
        parse_governance_tier(Some("team_shared"), 2)?,
        SpaceGovernanceTier::TeamShared
    );

    assert_eq!(
        parse_governance_tier(None, 1)?,
        SpaceGovernanceTier::PersonalPrivate
    );
    assert_eq!(
        parse_governance_tier(Some("personal_private"), 1)?,
        SpaceGovernanceTier::PersonalPrivate
    );
    assert_eq!(
        parse_governance_tier(Some("team_shared"), 1)?,
        SpaceGovernanceTier::TeamShared
    );
    assert!(matches!(
        parse_governance_tier(Some("invalid_tier"), 1),
        Err(AppError::BadRequest(_))
    ));
    Ok(())
}
