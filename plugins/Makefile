.PHONY: fmt clippy test fast build-sidecar

fmt:
	cargo fmt --all --check

clippy:
	cargo clippy --workspace --all-targets -- -D warnings

test:
	cargo test --workspace

fast: fmt clippy test

build-sidecar:
	cargo build --bin fdbase-echo-sidecar
