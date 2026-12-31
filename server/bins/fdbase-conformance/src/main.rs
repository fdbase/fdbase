//! FDBase protocol & extension conformance runner binary.

mod checks_fitout;
mod checks_host;
mod checks_manifest;
mod checks_ontology;
mod checks_openapi;
mod checks_wire;
mod report;

use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};

use crate::report::ConformanceReport;

/// Command-line interface for the FDBase conformance suite.
#[derive(Debug, Parser)]
#[command(
    name = "fdbase-conformance",
    version,
    about = "FDBase protocol, manifest, fitout, OpenAPI, ontology, and Wire v2 conformance suite"
)]
struct Cli {
    /// Emit structured JSON output instead of human-readable text.
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Probe a running FDBase host HTTP and SSE API surface.
    Host {
        /// Base URL of the running FDBase server.
        #[arg(long)]
        url: String,
        /// Optional bearer JWT token to verify authenticated endpoints and SSE stream.
        #[arg(long)]
        token: Option<String>,
    },
    /// Validate an `fdbase-extension.json` v2 manifest.
    Manifest {
        /// Path to the `fdbase-extension.json` file.
        #[arg(long)]
        path: PathBuf,
    },
    /// Validate a declarative `fitout.json` manifest and RFC 7396 L5 preservation.
    Fitout {
        /// Path to the `fitout.json` file.
        #[arg(long)]
        path: PathBuf,
    },
    /// Validate an OpenAPI 3.1.x contract document and all `$ref` pointers.
    Openapi {
        /// Path to the OpenAPI JSON file.
        #[arg(long)]
        path: PathBuf,
    },
    /// Validate an ontology schema JSON file (api_names, references, OSP/PSP policies).
    Ontology {
        /// Path to the ontology JSON file.
        #[arg(long)]
        path: PathBuf,
    },
    /// Spawn a Wire v2 sidecar binary and verify handshake, health probe, and clean exit.
    Wire {
        /// Path to the sidecar executable binary.
        #[arg(long)]
        bin: PathBuf,
        /// Per-step RPC timeout in seconds.
        #[arg(long, default_value_t = 10)]
        timeout_sec: u64,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();

    let report: ConformanceReport = match cli.command {
        Commands::Host { url, token } => checks_host::run_host_checks(&url, token.as_deref()).await,
        Commands::Manifest { path } => checks_manifest::run_manifest_checks(&path),
        Commands::Fitout { path } => checks_fitout::run_fitout_checks(&path),
        Commands::Openapi { path } => checks_openapi::run_openapi_checks(&path),
        Commands::Ontology { path } => checks_ontology::run_ontology_checks(&path),
        Commands::Wire { bin, timeout_sec } => {
            checks_wire::run_wire_checks(&bin, timeout_sec).await
        }
    };

    if cli.json {
        if let Err(err) = report.print_json() {
            eprintln!("failed to serialize conformance report: {err}");
            return ExitCode::FAILURE;
        }
    } else {
        report.print_human();
    }

    if report.passed {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
