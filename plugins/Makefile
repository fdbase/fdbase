.PHONY: fmt clippy test fast build-sidecar verify-scaffold registry-check

fmt:
	cargo fmt --all --check

clippy:
	cargo clippy --workspace --all-targets -- -D warnings

test:
	cargo test --workspace

fast: fmt clippy test

build-sidecar:
	cargo build --bin fdbase-echo-sidecar

verify-scaffold:
	@tmp_dir=$$(mktemp -d) && trap 'rm -rf "$$tmp_dir"' EXIT && CARGO_TARGET_DIR="$(CURDIR)/target" ./scripts/scaffold-plugin.sh sample-community-plugin "$$tmp_dir" --verify

registry-check:
	python3 -m unittest discover -s registry/scripts -v
	python3 registry/scripts/check-registry-hygiene.py
	python3 registry/scripts/build_index.py --check
