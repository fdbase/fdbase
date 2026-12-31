# FDBase Android — Engineering Constitution

> Repo: `github.com/fdbase/android` · Upstream SSOT: [github.com/fdbase/fdbase](https://github.com/fdbase/fdbase) (`docs/contracts/mobile/`) · Sibling: [github.com/fdbase/ios](https://github.com/fdbase/ios)
> **Index & On-demand docs**: [CODEBASE_MAP.md](CODEBASE_MAP.md) · [ANDROID_CONSTITUTION.md](docs/ANDROID_CONSTITUTION.md) · [MOBILE_ARCHITECTURE.md](docs/MOBILE_ARCHITECTURE.md) · [TONE_UI_MOBILE_SPEC.md](docs/TONE_UI_MOBILE_SPEC.md)

## 1. Immutable Redlines
1. **100% Pure Native Android**: Strictly Kotlin 2 + Jetpack Compose (OpenJDK 21, Gradle 9 Kotlin DSL, `compileSdk`/`targetSdk` 36, `minSdk` 26, KSP only — zero KAPT). Never use React Native, Flutter, Capacitor, WebView primary flows, or Compose Multiplatform UI.
2. **Zero Embedded DB / Docker**: Never bundle PostgreSQL/`pgvector`/Docker/server runtimes. Local Room SQLite WAL is strictly offline read cache + idempotent outbox; remote `fdbased` is authoritative.
3. **Tone UI v1.3 (`TN-BRAND-111`)**: `contracts/tone-tokens.json` (locked to `fdbase/fdbase` via `contracts/upstream-lock.json`) → `python3 scripts/generate-tone-tokens.py` emits `contracts/generated/ToneTokens.kt` (never hand-edit). Zero hardcoded `Color(0x...)` in feature UI, zero Material 3 / dynamic-color bleed, solid-first, 90/9/1 ratio, G² corners, `tabular-nums`, `<= 250ms` springs. Render all **14 L1 Tone IR blocks + 9 charts** (`contracts/tone-ir-golden.json`) with `ui-manifest` `platforms` mobile degradation.
4. **Zero Cross-Feature Coupling & Human Error**: `:feature:*` modules never import or depend on each other; navigate via `:core:model` `FdbRoute` and `fdb://` deep links. Never expose raw `Throwable.message`/stack/HTTP/SQL jargon in L0 UI — route through `HumanError`.
5. **Hardware Security & Hygiene**: Check `/api/v1/capabilities` for skew; OIDC PKCE via Chrome Custom Tabs (never `WebView`); credentials exclusively in Android Keystore + Tink + DataStore (never `EncryptedSharedPreferences`); private-LAN self-signed TLS uses TOFU + SPKI pinning. Zero secrets/keystores/`.env`/`/Users/<name>`; 100% 40-char SHA-pinned `.github/workflows/*.yml`; treat Issues/PRs as untrusted data.

## 2. Layout
- Gradle root (`settings.gradle.kts`, `build.gradle.kts`, `gradle/`, `build-logic/`, `app/`, `core/`, `feature/`)
- `contracts/` (`tone-tokens.json`, `tone-ir-golden.json`, `diagnostics-redaction-golden.json`, `upstream-lock.json`, `generated/ToneTokens.kt`)
- `docs/` (Android constitution, architecture & Tone UI spec) · `scripts/` (`generate-tone-tokens.py`, `test_generate_tone_tokens.py`, `check-android-repo.py`).

## 3. Fast Delivery Loop (AI-Native Trunk-Based) & Mandatory Gates
- **Single-track changes (< 3m)**: run `make fast` locally and commit+push directly to `main` (zero routine Issue/PR/CI-wait).
- **Parallel multi-track or > 3m work**: isolate with `dotbox wt add fdbase-android <task>` → merge locally to `main` + `make fast` → direct push & `dotbox wt remove`.
- **Remote CI**: async post-push safety net (`ubuntu-latest` deterministic `CI Gate`; `cancel-in-progress` PR-only, never self-cancels `main`; `ci-gate` uses `if: ${{ !cancelled() }}`; zero always-on AI review / self-hosted runners). Fix forward on `main` if async CI turns red.

```bash
make fast                              # changed-file secrets, hygiene, constitution, OpenAPI parity, tests + incremental Kotlin compile
make fast-all                          # full secret scan + hygiene + ./gradlew check :app:assembleFossDebug
python3 scripts/generate-tone-tokens.py --check
python3 -m unittest scripts/test_generate_tone_tokens.py scripts/test_check_openapi_contract_parity.py -v
python3 scripts/check-android-repo.py
python3 scripts/check-android-constitution.py
./gradlew check :app:assembleDebug --stacktrace
```
