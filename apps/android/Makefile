.PHONY: fast fast-all hygiene check

fast:
	@./scripts/fast-check.sh

fast-all:
	@./scripts/fast-check.sh --all

hygiene:
	@python3 scripts/check-android-repo.py
	@python3 scripts/check-android-constitution.py
	@python3 scripts/check-openapi-contract-parity.py

check:
	@./gradlew check :app:assembleFossDebug --build-cache --parallel --configuration-cache
