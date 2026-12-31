//! Sandboxed read/search filesystem tools (`file_read`, `file_search`, `grep_files`)
//! confined by `cap-std::fs::Dir`.

use std::io::Read;
use std::path::{Path, PathBuf};

use cap_std::fs::Dir;
use regex::RegexBuilder;

use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::FolderTrustLevel;
use crate::task_executor::{assert_not_sensitive_path, is_sensitive_path_segment};

use super::sandbox::{
    DEFAULT_LOCAL_READ_BYTES, LocalToolExecution, LocalWorkspaceSandbox, MAX_GREP_FILE_BYTES,
    MAX_LOCAL_READ_BYTES, MAX_SEARCH_FILES_SCANNED, MAX_SEARCH_RESULTS, SKIP_SEARCH_DIRS,
};

impl LocalWorkspaceSandbox {
    /// `file_read`: Read-only bounded file read confined by `cap-std::fs::Dir`.
    pub fn file_read(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::ReadOnly)?;
        let raw_path =
            input
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EdgeError::Sandbox {
                    code: "INVALID_ARGS",
                    message: "file_read requires string 'path'".to_string(),
                })?;
        let rel = self.validate_rel_path(raw_path, false)?;
        self.check_symlink_safety(&rel)?;

        let max_bytes = input
            .get("max_bytes")
            .or_else(|| input.get("maxBytes"))
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_LOCAL_READ_BYTES))
            .unwrap_or(DEFAULT_LOCAL_READ_BYTES);
        let start_line = input
            .get("start_line")
            .or_else(|| input.get("startLine"))
            .and_then(|v| v.as_u64())
            .map(|n| n.max(1) as usize);
        let end_line = input
            .get("end_line")
            .or_else(|| input.get("endLine"))
            .and_then(|v| v.as_u64())
            .map(|n| n.max(1) as usize);

        let mut file = self.dir.open(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_READ_FAILED",
            message: format!("failed to open '{}': {e}", rel.display()),
        })?;
        let meta = file.metadata().map_err(|e| EdgeError::Sandbox {
            code: "FILE_READ_FAILED",
            message: format!("failed to stat '{}': {e}", rel.display()),
        })?;
        if !meta.is_file() {
            return Err(EdgeError::Sandbox {
                code: "NOT_A_FILE",
                message: format!("'{}' is not a regular file", rel.display()),
            });
        }

        let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
        let mut limited = (&mut file).take((max_bytes as u64).saturating_add(1));
        limited
            .read_to_end(&mut buf)
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_READ_FAILED",
                message: format!("failed to read '{}': {e}", rel.display()),
            })?;
        let mut truncated = buf.len() > max_bytes;
        if truncated {
            buf.truncate(max_bytes);
        }
        if buf.contains(&0) {
            return Err(EdgeError::Sandbox {
                code: "BINARY_FILE",
                message: format!("'{}' appears to be a binary file", rel.display()),
            });
        }
        let full_text = String::from_utf8_lossy(&buf).into_owned();
        let content = if start_line.is_some() || end_line.is_some() {
            let s = start_line.unwrap_or(1);
            let lines: Vec<&str> = full_text.lines().collect();
            let e = end_line.unwrap_or(lines.len()).min(lines.len());
            if s > e || s == 0 {
                String::new()
            } else {
                let mut sliced = lines[s - 1..e].join("\n");
                if sliced.len() > max_bytes {
                    truncated = true;
                    sliced =
                        crate::compute_node::truncate_utf8_bytes(&sliced, max_bytes).to_string();
                }
                sliced
            }
        } else {
            full_text
        };

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "path": rel.to_string_lossy(),
                "sizeBytes": meta.len(),
                "truncated": truncated,
                "content": content,
            }),
            is_error: false,
            diff_patch: None,
        })
    }

    /// `file_search`: Bounded workspace file discovery confined by `cap-std::fs::Dir`,
    /// skipping `.git`/`target`/`node_modules`, symlinks, and sensitive paths.
    pub fn file_search(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::ReadOnly)?;
        let raw_subdir = input
            .get("path")
            .or_else(|| input.get("dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let base_rel = self.validate_rel_path(raw_subdir, true)?;
        if !base_rel.as_os_str().is_empty() {
            self.check_symlink_safety(&base_rel)?;
        }
        let pattern = input
            .get("pattern")
            .or_else(|| input.get("query"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let max_results = input
            .get("max_results")
            .or_else(|| input.get("maxResults"))
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_SEARCH_RESULTS))
            .unwrap_or(MAX_SEARCH_RESULTS);

        let matcher = if pattern.is_empty() {
            None
        } else {
            Some(build_glob_or_substring_regex(pattern)?)
        };

        let start_dir = self.open_search_dir(&base_rel)?;
        let mut matches = Vec::new();
        let mut scanned = 0usize;
        let mut truncated = false;
        walk_cap_dir(
            &start_dir,
            &base_rel,
            &mut scanned,
            &mut |rel_path, _dir, _entry_name| {
                let rel_str = rel_path.to_string_lossy().replace('\\', "/");
                let matched = match &matcher {
                    Some(re) => re.is_match(&rel_str),
                    None => true,
                };
                if matched {
                    if matches.len() >= max_results {
                        truncated = true;
                        return false;
                    }
                    matches.push(rel_str);
                }
                true
            },
        );
        if scanned >= MAX_SEARCH_FILES_SCANNED {
            truncated = true;
        }
        matches.sort();

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "matches": matches,
                "count": matches.len(),
                "scannedFiles": scanned,
                "truncated": truncated,
            }),
            is_error: false,
            diff_patch: None,
        })
    }

    /// `grep_files`: Bounded workspace content search confined by `cap-std::fs::Dir`,
    /// skipping `.git`/`target`/`node_modules`, symlinks, binary files, and sensitive paths.
    pub fn grep_files(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::ReadOnly)?;
        let pattern = input
            .get("pattern")
            .or_else(|| input.get("query"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "grep_files requires non-empty string 'pattern'".to_string(),
            })?;
        let raw_subdir = input
            .get("path")
            .or_else(|| input.get("dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let base_rel = self.validate_rel_path(raw_subdir, true)?;
        if !base_rel.as_os_str().is_empty() {
            self.check_symlink_safety(&base_rel)?;
        }
        let case_insensitive = input
            .get("case_insensitive")
            .or_else(|| input.get("caseInsensitive"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let literal = input
            .get("literal")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let max_results = input
            .get("max_results")
            .or_else(|| input.get("maxResults"))
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_SEARCH_RESULTS))
            .unwrap_or(MAX_SEARCH_RESULTS);

        let expr = if literal {
            regex::escape(pattern)
        } else {
            pattern.to_string()
        };
        let re = RegexBuilder::new(&expr)
            .case_insensitive(case_insensitive)
            .size_limit(1 << 20)
            .build()
            .map_err(|e| EdgeError::Sandbox {
                code: "INVALID_REGEX",
                message: format!("invalid grep pattern: {e}"),
            })?;

        let start_dir = self.open_search_dir(&base_rel)?;
        let mut hits: Vec<serde_json::Value> = Vec::new();
        let mut scanned = 0usize;
        let mut truncated = false;
        let mut read_buf = Vec::new();

        walk_cap_dir(
            &start_dir,
            &base_rel,
            &mut scanned,
            &mut |rel_path, parent_dir, entry_name| {
                if hits.len() >= max_results {
                    truncated = true;
                    return false;
                }
                let Ok(mut file) = parent_dir.open(entry_name) else {
                    return true;
                };
                read_buf.clear();
                let mut limited = (&mut file).take(MAX_GREP_FILE_BYTES as u64);
                if limited.read_to_end(&mut read_buf).is_err() || read_buf.contains(&0) {
                    return true;
                }
                let Ok(text) = std::str::from_utf8(&read_buf) else {
                    return true;
                };
                let rel_str = rel_path.to_string_lossy().replace('\\', "/");
                for (idx, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        if hits.len() >= max_results {
                            truncated = true;
                            return false;
                        }
                        let preview = crate::compute_node::truncate_utf8_bytes(line, 400);
                        hits.push(serde_json::json!({
                            "path": rel_str,
                            "line": idx + 1,
                            "text": preview,
                        }));
                    }
                }
                true
            },
        );
        if scanned >= MAX_SEARCH_FILES_SCANNED {
            truncated = true;
        }

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "matches": hits,
                "count": hits.len(),
                "scannedFiles": scanned,
                "truncated": truncated,
            }),
            is_error: false,
            diff_patch: None,
        })
    }

    fn open_search_dir(&self, base_rel: &Path) -> EdgeResult<Dir> {
        if base_rel.as_os_str().is_empty() {
            self.dir.try_clone().map_err(|e| EdgeError::Sandbox {
                code: "SEARCH_FAILED",
                message: format!("failed cloning workspace handle: {e}"),
            })
        } else {
            self.dir.open_dir(base_rel).map_err(|e| EdgeError::Sandbox {
                code: "SEARCH_FAILED",
                message: format!("failed opening directory '{}': {e}", base_rel.display()),
            })
        }
    }
}

fn walk_cap_dir<F>(dir: &Dir, prefix: &Path, scanned: &mut usize, on_file: &mut F) -> bool
where
    F: FnMut(&Path, &Dir, &str) -> bool,
{
    let Ok(entries) = dir.entries() else {
        return true;
    };
    for item in entries {
        if *scanned >= MAX_SEARCH_FILES_SCANNED {
            return false;
        }
        let Ok(entry) = item else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if is_sensitive_path_segment(&name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let rel = if prefix.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            prefix.join(&name)
        };
        if assert_not_sensitive_path(&rel).is_err() {
            continue;
        }
        if ft.is_dir() {
            if SKIP_SEARCH_DIRS.iter().any(|d| *d == name) {
                continue;
            }
            if let Ok(sub) = dir.open_dir(&name)
                && !walk_cap_dir(&sub, &rel, scanned, on_file)
            {
                return false;
            }
        } else if ft.is_file() {
            *scanned += 1;
            if !on_file(&rel, dir, &name) {
                return false;
            }
        }
    }
    true
}

fn build_glob_or_substring_regex(pattern: &str) -> EdgeResult<regex::Regex> {
    let has_glob = pattern.contains('*') || pattern.contains('?');
    let expr = if has_glob {
        let mut out = String::from("(?i)");
        let chars: Vec<char> = pattern.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if chars[i] == '*' {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    out.push_str(".*");
                    i += 2;
                    if i < chars.len() && chars[i] == '/' {
                        out.push_str("(?:/)?");
                        i += 1;
                    }
                } else {
                    out.push_str("[^/]*");
                    i += 1;
                }
            } else if chars[i] == '?' {
                out.push_str("[^/]");
                i += 1;
            } else {
                out.push_str(&regex::escape(&chars[i].to_string()));
                i += 1;
            }
        }
        out
    } else {
        format!("(?i){}", regex::escape(pattern))
    };

    RegexBuilder::new(&expr)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| EdgeError::Sandbox {
            code: "INVALID_PATTERN",
            message: format!("invalid file_search pattern: {e}"),
        })
}
