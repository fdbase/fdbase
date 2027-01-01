---
description: Read when running same-machine dual-version zero-tolerance pixel screenshot comparisons without committing baseline PNGs into Git.
---

# Same-Machine Zero-Tolerance UI Screenshot Comparison (`tools/ui-screenshots/`)

Compares `base` vs `head` PNG screenshots captured on the same machine with **0-pixel tolerance** (exact RGBA comparison) so visual regressions are caught deterministically without ever committing brittle PNG baselines into Git.

## Usage

```bash
node tools/ui-screenshots/compare.mjs \
  --base-dir /tmp/fdbase-shots-base \
  --head-dir /tmp/fdbase-shots-head \
  --out-dir /tmp/fdbase-shots-diff
```

## Rules

1. Never store `--base-dir`, `--head-dir`, or `--out-dir` inside the Git working tree (`tools/repo-lint.mjs` `no-repo-screenshots` enforces this).
2. Capture helpers freeze CSS transitions/animations, wait two animation frames, and use full-page memory cropping rather than `locator.screenshot()`.
3. Identical inputs strictly report `0 changed` and exit `0`; any 1-pixel or dimension mismatch exits `1`.
