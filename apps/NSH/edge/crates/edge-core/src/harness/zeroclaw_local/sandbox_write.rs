//! Sandboxed mutating filesystem tools (`file_edit`, `file_write`) confined by
//! `cap-std::fs::Dir` with unified diff synthesis (`DiffPatch`).

use std::io::{Read, Write};

use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::FolderTrustLevel;
use crate::harness::types::{
    MAX_DIFF_PATCH_BYTES, infer_language_from_path, synthesize_unified_diff,
};

use super::sandbox::{
    LocalDiffPatch, LocalToolExecution, LocalWorkspaceSandbox, MAX_LOCAL_WRITE_BYTES,
};

impl LocalWorkspaceSandbox {
    /// `file_edit`: Replaces `old_string` with `new_string` inside a `cap-std`-confined file
    /// and synthesizes a bounded unified diff (`DiffPatch`).
    pub fn file_edit(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::Standard)?;
        let raw_path =
            input
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EdgeError::Sandbox {
                    code: "INVALID_ARGS",
                    message: "file_edit requires string 'path'".to_string(),
                })?;
        let old_string = input
            .get("old_string")
            .or_else(|| input.get("oldString"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_edit requires string 'old_string'".to_string(),
            })?;
        let new_string = input
            .get("new_string")
            .or_else(|| input.get("newString"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_edit requires string 'new_string'".to_string(),
            })?;
        if old_string.is_empty() {
            return Err(EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_edit 'old_string' must not be empty".to_string(),
            });
        }
        let replace_all = input
            .get("replace_all")
            .or_else(|| input.get("replaceAll"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let rel = self.validate_rel_path(raw_path, false)?;
        self.check_symlink_safety(&rel)?;

        let mut file = self.dir.open(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_EDIT_FAILED",
            message: format!("failed to open '{}': {e}", rel.display()),
        })?;
        let mut raw_bytes = Vec::new();
        (&mut file)
            .take((MAX_LOCAL_WRITE_BYTES as u64).saturating_add(1))
            .read_to_end(&mut raw_bytes)
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_EDIT_FAILED",
                message: format!("failed to read '{}': {e}", rel.display()),
            })?;
        if raw_bytes.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(EdgeError::Sandbox {
                code: "PAYLOAD_TOO_LARGE",
                message: format!(
                    "file '{}' exceeds {MAX_LOCAL_WRITE_BYTES} byte edit ceiling",
                    rel.display()
                ),
            });
        }
        let old_text = String::from_utf8(raw_bytes).map_err(|_| EdgeError::Sandbox {
            code: "BINARY_FILE",
            message: format!("'{}' is not valid UTF-8 text", rel.display()),
        })?;
        drop(file);

        let occurrences = old_text.matches(old_string).count();
        if occurrences == 0 {
            return Err(EdgeError::Sandbox {
                code: "EDIT_MISMATCH",
                message: format!("'old_string' was not found in '{}'", rel.display()),
            });
        }
        if occurrences > 1 && !replace_all {
            return Err(EdgeError::Sandbox {
                code: "EDIT_AMBIGUOUS",
                message: format!(
                    "'old_string' matched {occurrences} times in '{}'; provide more context or set replace_all=true",
                    rel.display()
                ),
            });
        }

        let new_text = if replace_all {
            old_text.replace(old_string, new_string)
        } else {
            old_text.replacen(old_string, new_string, 1)
        };
        if new_text.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(EdgeError::Sandbox {
                code: "PAYLOAD_TOO_LARGE",
                message: format!("edited content exceeds {MAX_LOCAL_WRITE_BYTES} byte ceiling"),
            });
        }

        let mut out_file = self.dir.create(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_WRITE_FAILED",
            message: format!("failed to write '{}': {e}", rel.display()),
        })?;
        out_file
            .write_all(new_text.as_bytes())
            .and_then(|()| out_file.sync_all())
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_WRITE_FAILED",
                message: format!("failed syncing '{}': {e}", rel.display()),
            })?;

        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let diff = synthesize_unified_diff(&rel_str, &old_text, &new_text, MAX_DIFF_PATCH_BYTES);
        let language = infer_language_from_path(&rel_str);

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "path": rel_str,
                "replacements": if replace_all { occurrences } else { 1 },
                "bytesWritten": new_text.len(),
                "diff": diff,
            }),
            is_error: false,
            diff_patch: Some(LocalDiffPatch {
                path: rel_str,
                diff,
                language,
            }),
        })
    }

    /// `file_write`: Creates or overwrites a UTF-8 file inside `cap-std::fs::Dir`
    /// and synthesizes a bounded unified diff (`DiffPatch`).
    pub fn file_write(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::Standard)?;
        let raw_path =
            input
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EdgeError::Sandbox {
                    code: "INVALID_ARGS",
                    message: "file_write requires string 'path'".to_string(),
                })?;
        let content = input
            .get("content")
            .and_then(|v| v.as_str())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_write requires string 'content'".to_string(),
            })?;
        if content.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(EdgeError::Sandbox {
                code: "PAYLOAD_TOO_LARGE",
                message: format!("file_write content exceeds {MAX_LOCAL_WRITE_BYTES} byte ceiling"),
            });
        }

        let rel = self.validate_rel_path(raw_path, false)?;
        self.check_symlink_safety(&rel)?;

        let old_text = match self.dir.open(&rel) {
            Ok(mut existing) => {
                let mut buf = Vec::new();
                let _ = (&mut existing)
                    .take(MAX_LOCAL_WRITE_BYTES as u64)
                    .read_to_end(&mut buf);
                String::from_utf8(buf).unwrap_or_default()
            }
            Err(_) => String::new(),
        };

        if let Some(parent) = rel.parent()
            && !parent.as_os_str().is_empty()
        {
            self.dir
                .create_dir_all(parent)
                .map_err(|e| EdgeError::Sandbox {
                    code: "FILE_WRITE_FAILED",
                    message: format!("failed creating parent dirs for '{}': {e}", rel.display()),
                })?;
        }

        let mut out_file = self.dir.create(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_WRITE_FAILED",
            message: format!("failed creating '{}': {e}", rel.display()),
        })?;
        out_file
            .write_all(content.as_bytes())
            .and_then(|()| out_file.sync_all())
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_WRITE_FAILED",
                message: format!("failed syncing '{}': {e}", rel.display()),
            })?;

        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let diff = synthesize_unified_diff(&rel_str, &old_text, content, MAX_DIFF_PATCH_BYTES);
        let language = infer_language_from_path(&rel_str);

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "path": rel_str,
                "bytesWritten": content.len(),
                "diff": diff,
            }),
            is_error: false,
            diff_patch: Some(LocalDiffPatch {
                path: rel_str,
                diff,
                language,
            }),
        })
    }
}
