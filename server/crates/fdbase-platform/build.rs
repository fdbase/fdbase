use std::env;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

fn main() {
    let manifest_dir = match env::var("CARGO_MANIFEST_DIR") {
        Ok(dir) => PathBuf::from(dir),
        Err(err) => panic!("CARGO_MANIFEST_DIR not set: {err}"),
    };
    let migrations_dir = manifest_dir.join("../../migrations");
    println!("cargo:rerun-if-changed=../../migrations");

    let mut sql_files: Vec<(String, PathBuf)> = Vec::new();
    let entries = match fs::read_dir(&migrations_dir) {
        Ok(entries) => entries,
        Err(err) => panic!(
            "failed reading migrations directory '{}': {err}",
            migrations_dir.display()
        ),
    };

    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(err) => panic!("failed reading migration directory entry: {err}"),
        };
        let path = entry.path();
        if path.is_file()
            && path.extension().and_then(|ext| ext.to_str()) == Some("sql")
            && let Some(name) = path.file_name().and_then(|n| n.to_str())
        {
            println!("cargo:rerun-if-changed={}", path.display());
            let file_name = name.to_string();
            let canonical = fs::canonicalize(&path).unwrap_or(path);
            sql_files.push((file_name, canonical));
        }
    }

    sql_files.sort_by(|a, b| a.0.cmp(&b.0));

    let out_dir = match env::var("OUT_DIR") {
        Ok(dir) => PathBuf::from(dir),
        Err(err) => panic!("OUT_DIR not set: {err}"),
    };
    let dest_path = out_dir.join("embedded_migrations.rs");
    let mut out = match fs::File::create(&dest_path) {
        Ok(file) => file,
        Err(err) => panic!("failed creating '{}': {err}", dest_path.display()),
    };

    if let Err(err) = writeln!(
        out,
        "/// Compile-time embedded SQL migrations sorted by filename."
    ) {
        panic!("failed writing embedded_migrations.rs: {err}");
    }
    if let Err(err) = writeln!(out, "pub const EMBEDDED_MIGRATIONS: &[(&str, &str)] = &[") {
        panic!("failed writing embedded_migrations.rs: {err}");
    }
    for (name, abs_path) in sql_files {
        let path_str = abs_path.to_string_lossy();
        if let Err(err) = writeln!(out, "    ({name:?}, include_str!({path_str:?})),") {
            panic!("failed writing embedded_migrations.rs entry: {err}");
        }
    }
    if let Err(err) = writeln!(out, "];") {
        panic!("failed closing embedded_migrations.rs: {err}");
    }
}
