.PHONY: fast fast-all hygiene test

fast:
	@./scripts/fast-check.sh

fast-all:
	@./scripts/fast-check.sh --all

hygiene:
	@python3 scripts/check-ios-repo.py
	@python3 scripts/check-ios-tooling-config.py
	@python3 scripts/verify-ios-release-bundle.py --source-manifests

test:
	@swift test --disable-index-store --parallel -Xswiftc -warnings-as-errors
