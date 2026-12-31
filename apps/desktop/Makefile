.PHONY: fast hygiene

ARGS ?=

fast:
	@bash scripts/fast-check.sh $(ARGS)

hygiene:
	@python3 scripts/check-repo-hygiene.py
	@python3 scripts/check-client-routes-openapi.py
