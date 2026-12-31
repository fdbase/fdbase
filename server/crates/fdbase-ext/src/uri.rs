//! Canonical `fdb://<space_id>/<module>/<kind>/<id>[#<anchor>]` URI parser and formatter.

use std::fmt;
use std::str::FromStr;

use fdbase_proto::{AppError, SpaceId};

const FDB_URI_SCHEME: &str = "fdb://";

/// Strongly-validated canonical FDBase resource URI:
/// `fdb://<space_id>/<module>/<kind>/<id>[#<anchor>]`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FdbUri {
    pub space_id: SpaceId,
    pub module: String,
    pub kind: String,
    pub id: String,
    pub anchor: Option<String>,
}

impl FdbUri {
    /// Constructs and strictly validates a new [`FdbUri`].
    pub fn new(
        space_id: SpaceId,
        module: impl Into<String>,
        kind: impl Into<String>,
        id: impl Into<String>,
        anchor: Option<String>,
    ) -> Result<Self, AppError> {
        let module = module.into();
        let kind = kind.into();
        let id = id.into();

        validate_identifier("module", &module)?;
        validate_identifier("kind", &kind)?;
        validate_resource_id(&id)?;
        if let Some(ref anc) = anchor {
            validate_anchor(anc)?;
        }

        Ok(Self {
            space_id,
            module,
            kind,
            id,
            anchor,
        })
    }

    /// Parses and validates a canonical `fdb://<space_id>/<module>/<kind>/<id>[#<anchor>]` string.
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        let rest = raw.strip_prefix(FDB_URI_SCHEME).ok_or_else(|| {
            AppError::BadRequest(format!(
                "invalid FDB URI '{raw}': must start with '{FDB_URI_SCHEME}'"
            ))
        })?;

        let (path, anchor) = match rest.split_once('#') {
            Some((p, anc)) => {
                validate_anchor(anc)?;
                (p, Some(anc.to_string()))
            }
            None => (rest, None),
        };

        let segments: Vec<&str> = path.split('/').collect();
        if segments.len() != 4 {
            return Err(AppError::BadRequest(format!(
                "invalid FDB URI '{raw}': expected 4 path segments (<space_id>/<module>/<kind>/<id>), got {}",
                segments.len()
            )));
        }

        let space_id = SpaceId::from_str(segments[0]).map_err(|err| {
            AppError::BadRequest(format!(
                "invalid space_id '{}' in FDB URI '{raw}': {err}",
                segments[0]
            ))
        })?;

        Self::new(space_id, segments[1], segments[2], segments[3], anchor)
    }
}

impl fmt::Display for FdbUri {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{FDB_URI_SCHEME}{}/{}/{}/{}",
            self.space_id, self.module, self.kind, self.id
        )?;
        if let Some(ref anc) = self.anchor {
            write!(f, "#{anc}")?;
        }
        Ok(())
    }
}

impl FromStr for FdbUri {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

fn validate_identifier(label: &'static str, value: &str) -> Result<(), AppError> {
    if value.is_empty() || value.len() > 64 {
        return Err(AppError::BadRequest(format!(
            "invalid FDB URI {label} '{value}': must be 1..=64 characters"
        )));
    }
    let first_ok = value.chars().next().is_some_and(|c| c.is_ascii_lowercase());
    let all_ok = value
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if !first_ok || !all_ok {
        return Err(AppError::BadRequest(format!(
            "invalid FDB URI {label} '{value}': must start with a lowercase letter and contain only [a-z0-9_-]"
        )));
    }
    Ok(())
}

fn validate_resource_id(id: &str) -> Result<(), AppError> {
    if id.is_empty() || id.len() > 256 {
        return Err(AppError::BadRequest(format!(
            "invalid FDB URI id '{id}': must be 1..=256 characters"
        )));
    }
    if id
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '/' || c == '#')
    {
        return Err(AppError::BadRequest(format!(
            "invalid FDB URI id '{id}': contains forbidden characters"
        )));
    }
    Ok(())
}

fn validate_anchor(anchor: &str) -> Result<(), AppError> {
    if anchor.is_empty() || anchor.len() > 256 {
        return Err(AppError::BadRequest(
            "invalid FDB URI anchor: must be 1..=256 characters".into(),
        ));
    }
    if anchor
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '#')
    {
        return Err(AppError::BadRequest(format!(
            "invalid FDB URI anchor '{anchor}': contains forbidden characters"
        )));
    }
    Ok(())
}
