# FDBase Brand Guidelines — S1 实碑单圆核（纯黑白）

`brand/` 是 FDBase 6-in-1 Monorepo 的唯一品牌图标真源。所有端（Web、Site、Desktop、iOS、Android）均由本目录几何与纯黑白双模规范派生。

## 1. 基准网格与几何规范（`512 × 512`）

- **外层 Apple G² 超椭圆**（App Icon SVG / Favicon）：
  `M 256 16 C 460 16 496 52 496 256 C 496 460 460 496 256 496 C 52 496 16 460 16 256 C 16 52 52 16 256 16 Z`
- **左上实心主碑**：
  `M 106 160 C 106 130.18 130.18 106 160 106 L 352 106 C 381.82 106 406 130.18 406 160 L 406 224 L 352 224 A 128 128 0 0 0 224 352 L 224 406 L 160 406 C 130.18 406 106 381.82 106 352 Z`
- **右下独立单圆核**：
  圆心 `C = (340, 340)`，半径 `r = 66`（右缘与底缘齐平 `x = 406, y = 406`，与主碑同心弧形成均等呼吸河道）。

## 2. 纯黑白双模配色

| 模式 | 底色（超椭圆） | 描边（`stroke-width="5"`） | 图形（主碑 + 单圆核） |
| --- | --- | --- | --- |
| Dark Icon | `#09090B` | `#27272A` | `#FFFFFF` |
| Light Icon | `#FFFFFF` | `#E4E4E7` | `#09090B` |
| Dark Mark / Wordmark | 透明 | 无 | `#FAFAFA` |
| Light Mark / Wordmark | 透明 | 无 | `#09090B` |

## 3. 母版资产与各端同步

- **矢量母版**：`fdbase-icon-{dark,light}.svg`、`fdbase-mark-{dark,light}.svg`、`fdbase-favicon.svg`、`fdbase-wordmark-{dark,light}.svg`。
- **标准 PNG**：`fdbase-icon-dark-1024.png`、`fdbase-icon-light-1024.png`、`fdbase-icon-512.png`、`fdbase-icon-192.png`。
- **Web (`apps/web/`)**：`public/favicon.svg` 同步自 `brand/fdbase-favicon.svg`；`WindowBar.tsx` 内联纯黑白 `16×16` S1 Mark（`fill="currentColor"`）。
- **Site (`site/`)**：`public/favicon.svg` 与 `public/fdbase-icon-512.png` 同步自 `brand/`；`FdbaseMark.tsx` 使用纯黑白 `var(--tone-ink)`。
- **Desktop (`apps/desktop/`)**：`desktop/scripts/gen-icons.mjs` 读取 `brand/fdbase-icon-dark-1024.png` 并生成 `icon.png`、`icon.icns` 及 `trayTemplate{,@2x}.png`；`launcher/index.html` 内联 S1 Mark。
- **iOS (`apps/ios/`)**：`AppIcon.appiconset/AppIcon-{Dark,Light,Tinted}.png` 为满幅无外框 `1024×1024` 不透明 PNG，由系统自动裁切圆角。
- **Android (`apps/android/`)**：`ic_launcher_foreground.xml`（`108×108` 安全区 `24..84`）与 `ic_splash_mark.xml`（`48×48` 居中 `9..39`）使用精确 VectorDrawable 路径。
