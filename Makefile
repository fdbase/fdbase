.PHONY: env-up dev-db dev-server dev-web build-server build-cli build-conformance build-updater build-web build test-server test-e2e check-arch check-docs check-web check doctor openapi contract-schema contract-schema-update conformance sync-deploy verify-deploy release yank docker-up docker-down board

VERSION ?= $(shell tr -d '[:space:]' < VERSION)
COMMIT ?= $(shell git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
BUILD_TIME ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
IMAGE_VARIANT ?= native
GO_VERSION_LDFLAGS := \
	-X github.com/fdbase/fdbase/server/internal/config.Version=$(VERSION) \
	-X github.com/fdbase/fdbase/server/internal/config.Commit=$(COMMIT) \
	-X github.com/fdbase/fdbase/server/internal/config.BuildTime=$(BUILD_TIME) \
	-X github.com/fdbase/fdbase/server/internal/config.ImageVariant=$(IMAGE_VARIANT)

env-up:
	@if [ ! -f .env ]; then cp .env.example .env && echo "Created .env from .env.example"; fi
	docker compose up -d postgres --wait
	@set -eu; if [ -f .env ]; then set -a; . ./.env; set +a; fi; \
	docker exec fdbase-postgres psql -U "$${POSTGRES_USER:-fdbase}" -d "$${POSTGRES_DB:-fdbase}" -c "CREATE EXTENSION IF NOT EXISTS vector;"

dev-db:
	docker compose up -d postgres --wait

dev-server:
	@set -eu; \
	ROOT_DIR="$$(pwd)"; \
	if [ -f "$$ROOT_DIR/.env" ]; then set -a; . "$$ROOT_DIR/.env"; set +a; fi; \
	if [ -z "$${FDBASE_DATA_DIR:-}" ]; then export FDBASE_DATA_DIR="$$ROOT_DIR/data/fdbase"; \
	else case "$$FDBASE_DATA_DIR" in /*) ;; *) export FDBASE_DATA_DIR="$$ROOT_DIR/$${FDBASE_DATA_DIR#./}" ;; esac; fi; \
	if [ -z "$${FDBASE_WEB_DIST_DIR:-}" ]; then export FDBASE_WEB_DIST_DIR="$$ROOT_DIR/web/dist"; \
	else case "$$FDBASE_WEB_DIST_DIR" in /*) ;; *) export FDBASE_WEB_DIST_DIR="$$ROOT_DIR/$${FDBASE_WEB_DIST_DIR#./}" ;; esac; fi; \
	cd server && exec go run -ldflags="$(GO_VERSION_LDFLAGS)" ./cmd/fdbased

dev-web:
	pnpm --dir web dev

build-server:
	cd server && mkdir -p bin && go build -ldflags="$(GO_VERSION_LDFLAGS)" -o bin/fdbased ./cmd/fdbased

build-cli:
	cd server && mkdir -p bin && CGO_ENABLED=0 go build -ldflags="-s -w $(GO_VERSION_LDFLAGS)" -o bin/fdbase ./cmd/fdbase

build-conformance:
	cd server && mkdir -p bin && CGO_ENABLED=0 go build -ldflags="-s -w $(GO_VERSION_LDFLAGS)" -o bin/fdbase-conformance ./cmd/fdbase-conformance

build-updater:
	@if [ -d server/cmd/fdbase-updater ]; then \
		echo "Building server/cmd/fdbase-updater (v$(VERSION))..."; \
		cd server && mkdir -p bin && CGO_ENABLED=0 go build -ldflags="-s -w $(GO_VERSION_LDFLAGS)" -o bin/fdbase-updater ./cmd/fdbase-updater; \
	else \
		echo "server/cmd/fdbase-updater not found; skipping build-updater."; \
	fi

build-web:
	pnpm --dir web build

build: build-web build-server build-cli build-conformance build-updater

test-server:
	cd server/pkg/extsdk && go vet ./... && go test ./...
	cd server && go vet ./... && go test -p 4 ./...

test-e2e:
	cd server && go test -tags=e2e -p 1 -count=1 ./tests/e2e/...

check-arch:
	cd server && go test ./internal

check-docs:
	python3 scripts/check-docs.py

check-web:
	pnpm --dir web check

check: check-docs test-server check-web

doctor:
	cd server && go run -ldflags="$(GO_VERSION_LDFLAGS)" ./cmd/fdbase doctor

openapi:
	cd server && go run -ldflags="$(GO_VERSION_LDFLAGS)" ./cmd/fdbased --dump-openapi > ../docs/openapi.json

contract-schema:
	cd server && go test -count=1 -ldflags="$(GO_VERSION_LDFLAGS)" -run TestContractSchemaDrift ./internal/ext/contract

contract-schema-update:
	cd server && UPDATE_CONTRACT_SCHEMA=1 go test -count=1 -ldflags="$(GO_VERSION_LDFLAGS)" -run TestContractSchemaDrift ./internal/ext/contract

conformance: build-conformance
	@set -eu; \
	echo "==> fdbase-conformance wire"; \
	./server/bin/fdbase-conformance wire; \
	if [ -d plugins ]; then \
		manifests=$$(find plugins -name 'fdbase-extension.json' | sort); \
		if [ -n "$$manifests" ]; then \
			for m in $$manifests; do \
				echo "==> fdbase-conformance manifest $$m"; \
				./server/bin/fdbase-conformance manifest "$$m"; \
			done; \
		fi; \
	fi; \
	if [ -n "$${FDBASE_CONFORMANCE_URL:-}" ]; then \
		PROFILE="$${FDBASE_CONFORMANCE_PROFILE:-flagship}"; \
		echo "==> fdbase-conformance host --url $$FDBASE_CONFORMANCE_URL --profile $$PROFILE --min-extensions 0"; \
		./server/bin/fdbase-conformance host --url "$$FDBASE_CONFORMANCE_URL" --profile "$$PROFILE" --min-extensions 0; \
	else \
		echo "Tip: set FDBASE_CONFORMANCE_URL=http://127.0.0.1:8080 [FDBASE_CONFORMANCE_PROFILE=core|flagship] to also run live host conformance."; \
	fi

sync-deploy:
	bash scripts/sync-deploy-manifests.sh --sync

verify-deploy:
	@set -eu; \
	echo "==> [1/5] Checking VERSION single source of truth & deploy manifest invariants..."; \
	bash scripts/sync-deploy-manifests.sh --check; \
	echo "==> [2/5] Validating Docker Compose manifests..."; \
	docker compose -f docker-compose.yml config -q; \
	docker compose -f docker-compose.yml --profile workspace config -q; \
	docker compose -f docker-compose.yml --profile channels config -q; \
	docker compose -f docker-compose.yml --profile refinery config -q; \
	docker compose -f docker-compose.yml --profile observability config -q; \
	if env -u POSTGRES_PASSWORD -u RUSTFS_SECRET_KEY -u FDBASE_CLUSTER_SECRET docker compose -f deploy/compose/docker-compose.prod.yml --profile standalone config -q >/dev/null 2>&1; then \
		echo "ERROR: deploy/compose/docker-compose.prod.yml must fail-closed when required secrets are unset" >&2; exit 1; \
	fi; \
	POSTGRES_PASSWORD=ci-validate-placeholder RUSTFS_SECRET_KEY=ci-validate-placeholder FDBASE_CLUSTER_SECRET=ci-validate-placeholder docker compose -f deploy/compose/docker-compose.prod.yml config -q; \
	POSTGRES_PASSWORD=ci-validate-placeholder RUSTFS_SECRET_KEY=ci-validate-placeholder FDBASE_CLUSTER_SECRET=ci-validate-placeholder docker compose -f deploy/compose/docker-compose.prod.yml --profile standalone config -q; \
	POSTGRES_PASSWORD=ci-validate-placeholder RUSTFS_SECRET_KEY=ci-validate-placeholder FDBASE_CLUSTER_SECRET=ci-validate-placeholder docker compose -f deploy/compose/docker-compose.prod.yml --profile channels config -q; \
	POSTGRES_PASSWORD=ci-validate-placeholder RUSTFS_SECRET_KEY=ci-validate-placeholder FDBASE_CLUSTER_SECRET=ci-validate-placeholder docker compose -f deploy/compose/docker-compose.prod.yml --profile refinery config -q; \
	POSTGRES_PASSWORD=ci-validate-placeholder RUSTFS_SECRET_KEY=ci-validate-placeholder FDBASE_CLUSTER_SECRET=ci-validate-placeholder docker compose -f deploy/compose/docker-compose.prod.yml --profile observability config -q; \
	POSTGRES_PASSWORD=ci-validate-placeholder RUSTFS_SECRET_KEY=ci-validate-placeholder FDBASE_CLUSTER_SECRET=ci-validate-placeholder docker compose -f deploy/compose/docker-compose.prod.yml --profile ha config -q; \
	RUSTFS_SECRET_KEY=ci-validate-placeholder docker compose -f deploy/stores/1panel/docker-compose.yml config -q; \
	RUSTFS_SECRET_KEY=ci-validate-placeholder docker compose -f deploy/stores/casaos/docker-compose.yml config -q; \
	echo "==> [3/5] Checking shell & release scripts (bash -n, node --check & --dry-run)..."; \
	for s in $$(find deploy scripts -type f -name '*.sh' | sort); do \
		bash -n "$$s"; \
	done; \
	if command -v node >/dev/null 2>&1; then \
		node --check scripts/build-release-manifest.mjs; \
		node scripts/build-release-manifest.mjs --self-test >/dev/null; \
	fi; \
	bash deploy/compose/upgrade-docker.sh --dry-run >/dev/null; \
	bash deploy/systemd/install.sh --dry-run >/dev/null; \
	bash deploy/oem/first-boot.sh --dry-run >/dev/null; \
	echo "==> [4/5] Validating YAML syntax..."; \
	WORKFLOW_YAMLS=$$(find .github/workflows -maxdepth 1 -type f \( -name '*.yml' -o -name '*.yaml' \) | sort | tr '\n' ' '); \
	YAML_FILES="$$WORKFLOW_YAMLS docker-compose.yml deploy/compose/docker-compose.prod.yml deploy/compose/prometheus.yml deploy/stores/1panel/data.yml deploy/stores/1panel/docker-compose.yml deploy/stores/casaos/docker-compose.yml deploy/oem/cloud-init/user-data.yaml deploy/helm/fdbase/Chart.yaml deploy/helm/fdbase/values.yaml"; \
	if python3 -c "import yaml" 2>/dev/null; then \
		python3 -c 'import sys, yaml; [yaml.safe_load(open(p, encoding="utf-8")) for p in sys.argv[1:]]; print("YAML OK (" + str(len(sys.argv)-1) + " files)")' $$YAML_FILES; \
	elif command -v ruby >/dev/null 2>&1; then \
		ruby -ryaml -e 'ARGV.each { |p| data = YAML.safe_load(File.read(p), aliases: true); raise "Empty YAML: #{p}" if data.nil? }; puts "YAML OK (#{ARGV.length} files)"' $$YAML_FILES; \
	else \
		echo "ERROR: neither Python PyYAML nor Ruby YAML is available for YAML validation" >&2; exit 1; \
	fi; \
	echo "==> [5/5] Checking Kubernetes Helm Chart..."; \
	if command -v helm >/dev/null 2>&1; then \
		helm lint deploy/helm/fdbase; \
		helm template fdbase deploy/helm/fdbase >/dev/null; \
		helm template fdbase-pss deploy/helm/fdbase --set initDirs.fixOwnership=false --set storage.rustfs.existingSecret=fdbase-rustfs --set storage.rustfs.gitopsMode=true >/dev/null; \
		helm template fdbase-ha deploy/helm/fdbase --set ha.enabled=true --set replicaCount=2 --set ingress.enabled=true --set autoscaling.enabled=true --set database.existingSecret=fdbase-db --set ha.existingSecret=fdbase-ha --set storage.rustfs.existingSecret=fdbase-rustfs --set storage.rustfs.gitopsMode=true >/dev/null; \
	else \
		echo "helm CLI not installed locally; running static Helm template bracket & structure check..."; \
		python3 -c 'import glob, sys; files = sorted(glob.glob("deploy/helm/fdbase/templates/*")); assert len(files) >= 8, f"expected >=8 templates, got {len(files)}"; [None for f in files for txt in [open(f, encoding="utf-8").read()] if txt.count("{{") != txt.count("}}") and sys.exit(f"Unbalanced Helm braces in {f}")]; print(f"Helm static check OK ({len(files)} templates)")'; \
	fi; \
	echo "ALL DEPLOY VERIFICATION CHECKS PASSED."

release:
	@bash scripts/cut-release.sh release --version "$(VERSION)" $(if $(CHANNEL),--channel "$(CHANNEL)",) $(if $(DRY_RUN),--dry-run,) $(if $(SKIP_CHECK),--skip-check,) $(if $(TAG),--tag,) $(if $(PUSH),--push,)

yank:
	@bash scripts/cut-release.sh yank --version "$(VERSION)" --reason "$(REASON)" $(if $(SUPERSEDED_BY),--superseded-by "$(SUPERSEDED_BY)",) $(if $(DRY_RUN),--dry-run,)

docker-up:
	docker compose up -d --build

docker-down:
	docker compose down

board:
	@bash scripts/board.sh $(ARGS)
