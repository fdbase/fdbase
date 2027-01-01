SHELL := /usr/bin/env bash

COMPOSE_PROD := deploy/docker-compose.yml
COMPOSE_DEV  := deploy/docker-compose.dev.yml
DEV_DATABASE_URL ?= postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase
DOCKER_IMAGE ?= fdbase:local
SMOKE_URL ?= http://127.0.0.1:8080

.PHONY: help dev-db dev-db-down dev-server dev-web wt-add wt-land wt-remove wt-list \
        sandbox-env sandbox-clean change-plan smart-fast fast check \
        lint-repo lint-arch test-tools test-plugins test-desktop test-ios \
        test-android test-site eval hooks seed-worktree \
        build-web build-rust build-all build-desktop install-desktop docker-build docker-up docker-down \
        smoke soak openapi api-client api-client-check clean

help:
	@echo "FDBase — Unified Monorepo Developer & Release Targets"
	@echo "  make dev-db        Start local PostgreSQL 17 (127.0.0.1:5436)"
	@echo "  make dev-db-down   Stop local PostgreSQL 17"
	@echo "  make dev-server    Run fdbased locally (auto-isolated port & DB inside a worktree)"
	@echo "  make dev-web       Run Vite frontend dev server (auto-isolated port inside a worktree)"
	@echo "  make wt-add TASK=s Create/reuse isolated worktree in .worktrees/<s> + sandbox env"
	@echo "  make wt-land TASK=s Atomically rebase, smart-fast verify, merge to main, push, and clean up"
	@echo "  make wt-remove TASK=s Safely clean sandbox and remove worktree"
	@echo "  make wt-list       List active secondary worktrees"
	@echo "  make sandbox-env   Inspect/init isolated sandbox env for current worktree"
	@echo "  make sandbox-clean Stop sandbox ports and drop temporary worktree DB/data"
	@echo "  make change-plan   Classify current diff tier, size budget, and minimal verify commands"
	@echo "  make lint-repo     Run deterministic repository lint (tools/repo-lint.mjs)"
	@echo "  make lint-arch     Run architecture boundary lints (sql-ownership, migrate, file-size-ratchet)"
	@echo "  make test-tools    Run Node and Python unit tests for repo tooling"
	@echo "  make test-plugins  Run plugins/ Rust workspace fmt, clippy, and tests"
	@echo "  make test-desktop  Run apps/NSH/ native desktop fast verification suite"
	@echo "  make test-ios      Run apps/ios/ fast verification suite"
	@echo "  make test-android  Run apps/android/ fast verification suite"
	@echo "  make test-site     Run site/ fast verification suite"
	@echo "  make eval          Run deterministic 10/10 Mock LLM state-assertion eval suite"
	@echo "  make hooks         Configure git core.hooksPath to .githooks"
	@echo "  make seed-worktree Seed a fresh git worktree (python3 tools/seed-worktree.py)"
	@echo "  make smart-fast    Diff-scoped quality gate via tools/smart-test.mjs (1 line per check)"
	@echo "  make fast          Full server + web quality gate (repo-lint + fmt + clippy + test + web)"
	@echo "  make check         Quick server compile and apps/web typecheck + lint check"
	@echo "  make build-web     Build production frontend bundle (apps/web/dist)"
	@echo "  make build-rust    Build release Rust binaries (server/: fdbase, fdbased, updater, cli)"
	@echo "  make build-all     Build apps/web/dist and embed into release Rust binaries"
	@echo "  make build-desktop Build apps/web/dist, release fdbase, and apps/NSH native bundle"
	@echo "  make install-desktop Build, package arm64 macOS FDBase.app with portable PG17, and install to /Applications/FDBase.app"
	@echo "  make docker-build  Build production Docker image ($(DOCKER_IMAGE))"
	@echo "  make docker-up     Start production Docker Compose stack"
	@echo "  make docker-down   Stop production Docker Compose stack"
	@echo "  make smoke         Run deployment smoke test against $(SMOKE_URL)"
	@echo "  make soak          Run 15-minute mixed SSE + API endurance soak test"
	@echo "  make openapi       Export OpenAPI 3.1 contract to docs/openapi.json"
	@echo "  make api-client    Generate @fdbase/api-client TypeScript contracts from docs/openapi.json"
	@echo "  make api-client-check Verify @fdbase/api-client generated files match docs/openapi.json"
	@echo "  make clean         Remove server/target and apps/web/dist artifacts"

dev-db:
	docker compose -f $(COMPOSE_DEV) up -d --wait

dev-db-down:
	docker compose -f $(COMPOSE_DEV) down

dev-server:
	@eval "$$(node tools/sandbox-env.mjs env --shell)"; \
	cd server && DATABASE_URL="$${DATABASE_URL:-$(DEV_DATABASE_URL)}" FDBASE_BIND_ADDR="$${FDBASE_BIND_ADDR}" FDBASE_DATA_DIR="$${FDBASE_DATA_DIR}" cargo run --bin fdbased -- serve

dev-web:
	@eval "$$(node tools/sandbox-env.mjs env --shell)"; \
	pnpm --dir apps/web dev

wt-add:
	@test -n "$(TASK)" || (echo "Usage: make wt-add TASK=<slug>" >&2; exit 1)
	node tools/wt.mjs add "$(TASK)"

wt-land:
	@test -n "$(TASK)" || (echo "Usage: make wt-land TASK=<slug>" >&2; exit 1)
	node tools/wt.mjs land "$(TASK)"

wt-remove:
	@test -n "$(TASK)" || (echo "Usage: make wt-remove TASK=<slug>" >&2; exit 1)
	node tools/wt.mjs remove "$(TASK)"

wt-list:
	node tools/wt.mjs list

sandbox-env:
	node tools/sandbox-env.mjs init && node tools/sandbox-env.mjs env --shell

sandbox-clean:
	node tools/sandbox-env.mjs clean

change-plan:
	node tools/change-plan.mjs

lint-repo:
	node tools/repo-lint.mjs

lint-arch:
	node tools/sql-ownership-lint.mjs && node tools/migrate-lint.mjs && node tools/file-size-ratchet.mjs

test-tools:
	@shopt -s nullglob; \
	js_tests=(); \
	for f in tools/*-test.mjs tools/hooks/*-test.mjs apps/web/tools/*-test.mjs; do \
		[ "$$f" = "tools/smart-test.mjs" ] && continue; \
		js_tests+=("$$f"); \
	done; \
	if [ $${#js_tests[@]} -gt 0 ]; then node --test "$${js_tests[@]}" || exit 1; fi; \
	py_tests=(tools/*-test.py); \
	for f in "$${py_tests[@]}"; do PYTHONDONTWRITEBYTECODE=1 python3 "$$f" || exit 1; done

test-plugins:
	$(MAKE) -C plugins fast

test-desktop:
	$(MAKE) -C apps/NSH fast

test-ios:
	$(MAKE) -C apps/ios fast

test-android:
	$(MAKE) -C apps/android fast

test-site:
	$(MAKE) -C site fast

eval:
	PYTHONDONTWRITEBYTECODE=1 python3 tools/eval/run_eval.py

hooks:
	git config core.hooksPath .githooks

seed-worktree:
	python3 tools/seed-worktree.py

smart-fast:
	node tools/smart-test.mjs

fast:
	node tools/repo-lint.mjs \
		&& (cd server && cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace) \
		&& pnpm --dir apps/web typecheck && pnpm --dir apps/web lint && pnpm --dir apps/web build

check:
	(cd server && cargo check --workspace --all-targets) && pnpm --dir apps/web typecheck && pnpm --dir apps/web lint

build-web:
	pnpm --dir apps/web build

build-rust:
	cd server && cargo build --release --bin fdbase --bin fdbased --bin fdbase-updater-bin --bin fdbase-cli

build-all: build-web
	cd server && cargo build --release -p fdbased --bin fdbase --bin fdbased --features embed-web && cargo build --release --bin fdbase-updater-bin --bin fdbase-cli

build-desktop:
	$(MAKE) build-web && (cd server && cargo build --release -p fdbased --bin fdbase --features embed-web) && $(MAKE) -C apps/NSH build

install-desktop: build-desktop
	$(MAKE) -C apps/NSH install

docker-build:
	docker build -f deploy/Dockerfile -t $(DOCKER_IMAGE) .

docker-up:
	docker compose -f $(COMPOSE_PROD) up -d --build

docker-down:
	docker compose -f $(COMPOSE_PROD) down

smoke:
	./deploy/scripts/smoke-deploy.sh $(SMOKE_URL)

soak:
	node tools/soak-test.mjs --duration-sec 900 --sse-clients 100

openapi:
	cd server && cargo run -p fdbase-cli -- openapi --out ../docs/openapi.json

api-client:
	node tools/generate-api-client.mjs

api-client-check:
	node tools/generate-api-client.mjs --check

clean:
	(cd server && cargo clean) && rm -rf apps/web/dist
