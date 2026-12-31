# FDBase Official Extension Registry (`github.com/fdbase/registry`)

Catalog repository for the [FDBase](https://github.com/fdbase/fdbase) extension store. It stores only JSON metadata files (`entries/{plugins,templates,themes}/*.json` and declarative `presets/*.json` pointer manifests) plus validation and Ed25519 signing scripts — no source code, binaries, or secrets.

- **Store Catalog JSON**: `https://fdbase.com/registry/index.json`
- **Signature**: `https://fdbase.com/registry/index.json.sig` (Ed25519 signature over `index.json`)
- **Public Key**: `https://fdbase.com/registry/public.key` (also tracked in [public.key](public.key))
- **Extension Guide**: [FDBase Extension Standard](https://github.com/fdbase/fdbase/blob/main/docs/EXTENSION_STANDARD.md)

---

## Repository Layout

```text
entries/
  plugins/                    # Standalone plugins (channels, connectors, Office, ERP, PM & business apps)
  templates/                  # No-code business templates
  themes/                     # No-code visual themes
presets/                      # Declarative ADR-0014 preset pointer manifests (opc / enterprise)
scripts/
  build_index.py              # Validates entries, builds dist/index.json, signs & checks URLs
  check-registry-hygiene.py   # Security & formatting checks
  test_build_index.py         # Offline unit tests
.github/workflows/
  ci.yml                      # PR validation
  publish-registry.yml        # Builds, signs, and publishes index.json to Cloudflare R2
  verify-links.yml            # Weekly download URL check
```

---

## How to Submit or Update an Extension

1. Follow the [FDBase Extension Standard](https://github.com/fdbase/fdbase/blob/main/docs/EXTENSION_STANDARD.md) so your extension has a manifest, `icon.svg`, and `README.md`.
2. Add or edit `entries/<species>s/<slug>.json` (filename must match `slug`):
   - Download URLs must use `https://` and include the exact `sha256` and `sizeBytes`.
   - Plugins: per-OS/Arch `.fdbpkg` packages (`<= 50 MiB`) and/or a pinned container image digest (`sha256:...`).
   - Templates & themes: no-code `.fdbpkg` packages (`<= 16 MiB`), with plugin dependencies listed in `requiresPlugins`.
3. Run the local checks before opening a PR:

```bash
python3 -m unittest discover -s scripts -p "test_*.py" -v
python3 scripts/check-registry-hygiene.py
python3 scripts/build_index.py --check --out dist/index.json
```

4. Optionally verify live download links:

```bash
python3 scripts/build_index.py --check --verify-live-urls
```

5. Open a PR against `main`. Once merged, `publish-registry.yml` automatically builds, signs, and publishes `index.json` to `https://fdbase.com/registry/`, updating both the website store and in-app store.

---

## Verifying the Signature Locally

```bash
python3 scripts/build_index.py --out dist/index.json

python3 scripts/build_index.py \
  --verify dist/index.json \
  --signature dist/index.json.sig \
  --public-key public.key
```

---

## Private Company Mirrors & Offline Mode

- **Private mirror**: Fork this repo, point entry URLs to your internal HTTPS file server or S3/R2 bucket, generate an Ed25519 keypair, and build with `--allow-custom-origins`:
  ```bash
  openssl genpkey -algorithm ED25519 -out org-registry-priv.pem
  openssl pkey -in org-registry-priv.pem -pubout -out org-registry-pub.pem

  python3 scripts/build_index.py --allow-custom-origins --check \
    --out dist/index.json \
    --sign-out dist/index.json.sig \
    --public-key-out dist/public.key \
    --private-key org-registry-priv.pem
  ```
  Then point your FDBase server to `FDBASE_REGISTRY_INDEX_URL=https://registry.internal.example/index.json` with `org-registry-pub.pem`.
- **Offline / Air-gapped mode**: Set `FDBASE_REGISTRY_OFFLINE=true` and upload `.fdbpkg` files directly in the admin panel or CLI.

---

## License

Apache License 2.0 — Copyright © 2026 **Ningbo Xinghe Chuangzhi Technology Co., Ltd. (宁波星核创智科技有限公司)**. See [LICENSE](LICENSE).
