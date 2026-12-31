---
description: Read before executing the final v1.0.0 repository cutover from legacy Go fdbase to the unified 6-in-1 pure-Rust monorepo after human sign-off.
---

# FDBase `v1.0.0` Monorepo Cutover Checklist

> **Hard Safety Rule**: NEVER execute Steps 2–4 below without explicit human approval after reviewing the Release Audit report. Keep `fdbase-fitouts` strictly private (`PROPRIETARY`), keep `github.com/fdbase/.github` as a separate org-profile repository, and NEVER modify `fdbase-mail` (independent repository).

---

## 1. Pre-Cutover Verification Gates (Automated, Local-Only)

All 6 consolidated modules inside the unified monorepo (`github.com/fdbase/fdbase`), plus private `fdbase-fitouts` and org `.github`, must pass locally before cutover approval:

- [ ] **Server & Web (`server/` + `apps/web/`)**: `make build-all` succeeds (`fdbased --features embed-web`, `fdbase-updater-bin`, `fdbase-cli`), release binary size (`<= 25 MB`) & idle RSS (`<= 25 MB`) recorded, `make lint-repo && make lint-arch && make test-tools` PASS, `bash scripts/sync-deploy-manifests.sh --check` PASS, `node --test tools/palette-parity-test.mjs && node --test tools/install-sh-test.mjs` PASS, `fdbase-conformance openapi` PASS against root `docs/openapi.json`, all PG17 E2E tests (`arch_boundary` + `e2e_v0_1..v0_9`) PASS, `make eval` (10/10) + `make eval-rag` (15/15) + `node tools/text-fit.mjs --self-hosted --stress` PASS.
- [ ] **Plugins (`plugins/`)**: `make test-plugins` (`cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace && cargo build --workspace --bins`) + `registry/check-registry-hygiene.py` PASS at `1.0.0`.
- [ ] **Desktop (`apps/desktop/`)**: `make test-desktop` + `check-client-routes-openapi.py --openapi ../../docs/openapi.json` + `edge/` `cargo test` + `desktop/` `pnpm typecheck` PASS.
- [ ] **iOS (`apps/ios/`)**: `make test-ios` + `check-ios-repo.py` + `check-ios-openapi-parity.py` + `swift test --parallel -Xswiftc -warnings-as-errors` PASS.
- [ ] **Android (`apps/android/`)**: `make test-android` + `check-android-repo.py` + `check-android-constitution.py` + `check-openapi-contract-parity.py` + `./gradlew check :app:verifyRoborazziFossDebug` PASS.
- [ ] **Site (`site/`)**: `make test-site` + `pnpm --dir site build` + `site/scripts/sync-registry.mjs` aligned to `../plugins/registry/index.json` PASS.
- [ ] **Separate Private & Org Repos**:
  - `fdbase-fitouts` (`PROPRIETARY`, private): showroom default image aligned to `1.0.0`, `make fast-all` PASS, zero proprietary assets leaked into the public monorepo.
  - `fdbase-dot-github` (`github.com/fdbase/.github`, separate org repo): `make check` + `org_hygiene.py` PASS.

---

## 2. Archive Legacy Go Repository (`~/code/fdbase` -> `fdbase-go-archive`)

Execute ONLY after explicit user sign-off:

1. Verify `~/code/fdbase` working tree is clean (`git status`) and capture final legacy SHA:
   ```bash
   git -C ~/code/fdbase rev-parse HEAD
   ```
2. Create private archive repo `github.com/fdbase/fdbase-go-archive` (if not already present) and push full history + tags:
   ```bash
   git -C ~/code/fdbase remote add archive git@github.com:fdbase/fdbase-go-archive.git
   git -C ~/code/fdbase push --mirror archive
   ```
3. Mark `github.com/fdbase/fdbase-go-archive` as **Private + Archived (Read-Only)** in GitHub settings.

---

## 3. Cut Over `github.com/fdbase/fdbase` to the 6-in-1 Monorepo (`v1.0.0`)

Execute ONLY after Step 2 mirror archive is verified:

1. Seal final `v1.0.0` annotated tag on the unified monorepo (`fdbase`):
   ```bash
   git tag -a v1.0.0 -m "FDBase v1.0.0 (Unified Pure-Rust Monorepo)"
   ```
2. Push clean `main` + `v1.0.0` tag to `github.com/fdbase/fdbase` (6-in-1 monorepo containing `server/`, `plugins/`, `apps/{web,desktop,ios,android}/`, `site/`).
3. Sync separate repos independently:
   - `fdbase-fitouts` remains private (`PROPRIETARY`) and outside the public monorepo.
   - `github.com/fdbase/.github` remains a separate org-level profile/community-health repository.
   - Archive superseded standalone public repos (`fdbase-plugins`, `fdbase-desktop`, `fdbase-ios`, `fdbase-android`, `fdbase-site`) with pointers to `github.com/fdbase/fdbase` once verified.
4. Verify `.github/workflows/release.yml` publishes signed `v1.0.0/*` artifacts + `manifest.json.sig` + `manifest.json` to R2 and `deploy/install.sh` verifies SHA-256 cleanly.
5. Keep `fdbase-mail` strictly untouched.

---

## 4. Post-Cutover DotBox Synchronization

1. Run `dotbox refresh --prune` and update local workspace pointers in `dotbox/local/projects.md` once local directory migration is complete.
2. Verify `https://fdbase.com` / `releases-worker` serves `1.0.0` dynamically with zero stale version references.
