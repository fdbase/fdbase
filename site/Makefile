.PHONY: fast fast-all typecheck test build deploy

fast:
	@bash scripts/fast-check.sh

fast-all:
	@bash scripts/fast-check.sh --all

typecheck:
	pnpm run typecheck
	./node_modules/.bin/tsc -p worker/tsconfig.json --noEmit
	./node_modules/.bin/tsc -p releases-worker/tsconfig.json --noEmit
	./node_modules/.bin/tsc -p ingest-worker/tsconfig.json --noEmit

test:
	node --test scripts/safeHref.test.mjs
	node --test worker/seo.test.ts
	(cd releases-worker && node --test test/worker.test.ts)
	(cd ingest-worker && node --test test/worker.test.ts)

build:
	pnpm run build

deploy:
	pnpm run deploy
