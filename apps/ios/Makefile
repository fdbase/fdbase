SHELL := /usr/bin/env bash

.PHONY: fast fast-all hygiene test build-signed archive-signed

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

build-signed:
	@set -euo pipefail; \
	for env_file in .env.signing ../../.env.signing; do \
		if [[ -f "$$env_file" ]]; then \
			while IFS= read -r line || [[ -n "$$line" ]]; do \
				line="$${line%$$'\r'}"; \
				[[ -z "$$line" || "$$line" =~ ^[[:space:]]*# ]] && continue; \
				line="$${line#export }"; \
				[[ "$$line" == *"="* ]] || continue; \
				key="$${line%%=*}"; val="$${line#*=}"; \
				key="$$(printf '%s' "$$key" | sed 's/^[[:space:]]*//;s/[[:space:]]*$$//')"; \
				[[ "$$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$$ ]] || continue; \
				[[ -n "$${!key:-}" ]] && continue; \
				if [[ "$$val" =~ ^\"(.*)\"$$ ]]; then val="$${BASH_REMATCH[1]}"; \
				elif [[ "$$val" =~ ^\'(.*)\'$$ ]]; then val="$${BASH_REMATCH[1]}"; fi; \
				export "$$key=$$val"; \
			done < "$$env_file"; \
		fi; \
	done; \
	if [[ -z "$${APPLE_TEAM_ID:-}" ]]; then \
		echo "error: APPLE_TEAM_ID is required (set in env or .env.signing)" >&2; \
		exit 1; \
	fi; \
	AUTH_ARGS=(); \
	if [[ -n "$${ASC_KEY_PATH:-}" && -n "$${ASC_KEY_ID:-}" && -n "$${ASC_ISSUER_ID:-}" ]]; then \
		AUTH_ARGS+=(-authenticationKeyPath "$$ASC_KEY_PATH" -authenticationKeyID "$$ASC_KEY_ID" -authenticationKeyIssuerID "$$ASC_ISSUER_ID"); \
	fi; \
	xcodebuild build \
		-project FDBase.xcodeproj \
		-scheme FDBase \
		-destination 'generic/platform=iOS' \
		-derivedDataPath .derived-data \
		DEVELOPMENT_TEAM="$$APPLE_TEAM_ID" \
		-allowProvisioningUpdates \
		$${AUTH_ARGS[@]+"$${AUTH_ARGS[@]}"}

archive-signed:
	@set -euo pipefail; \
	for env_file in .env.signing ../../.env.signing; do \
		if [[ -f "$$env_file" ]]; then \
			while IFS= read -r line || [[ -n "$$line" ]]; do \
				line="$${line%$$'\r'}"; \
				[[ -z "$$line" || "$$line" =~ ^[[:space:]]*# ]] && continue; \
				line="$${line#export }"; \
				[[ "$$line" == *"="* ]] || continue; \
				key="$${line%%=*}"; val="$${line#*=}"; \
				key="$$(printf '%s' "$$key" | sed 's/^[[:space:]]*//;s/[[:space:]]*$$//')"; \
				[[ "$$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$$ ]] || continue; \
				[[ -n "$${!key:-}" ]] && continue; \
				if [[ "$$val" =~ ^\"(.*)\"$$ ]]; then val="$${BASH_REMATCH[1]}"; \
				elif [[ "$$val" =~ ^\'(.*)\'$$ ]]; then val="$${BASH_REMATCH[1]}"; fi; \
				export "$$key=$$val"; \
			done < "$$env_file"; \
		fi; \
	done; \
	if [[ -z "$${APPLE_TEAM_ID:-}" ]]; then \
		echo "error: APPLE_TEAM_ID is required (set in env or .env.signing)" >&2; \
		exit 1; \
	fi; \
	AUTH_ARGS=(); \
	if [[ -n "$${ASC_KEY_PATH:-}" && -n "$${ASC_KEY_ID:-}" && -n "$${ASC_ISSUER_ID:-}" ]]; then \
		AUTH_ARGS+=(-authenticationKeyPath "$$ASC_KEY_PATH" -authenticationKeyID "$$ASC_KEY_ID" -authenticationKeyIssuerID "$$ASC_ISSUER_ID"); \
	fi; \
	mkdir -p build; \
	xcodebuild archive \
		-project FDBase.xcodeproj \
		-scheme FDBase \
		-destination 'generic/platform=iOS' \
		-derivedDataPath .derived-data \
		-archivePath build/FDBase.xcarchive \
		DEVELOPMENT_TEAM="$$APPLE_TEAM_ID" \
		-allowProvisioningUpdates \
		$${AUTH_ARGS[@]+"$${AUTH_ARGS[@]}"}
