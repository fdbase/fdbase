# FDBase 品牌视觉规范（v1.1 · 对齐 Tone UI v12.0）

本目录为 **FDBase** 的官方定稿品牌资产母版与默认 [`brand.json`](brand.json) 白标规范模板。全套界面设计系统以 **[Tone UI（`TN-BRAND-111 v12.0`）](https://tonenote.chendahuang.com/zh/ai)** 为单一事实来源（SSOT）。

## 1. 几何构造真源（Triple-Concentric Dual-Arc × Apple G² Squircle）

基于 `512 × 512` 基准网格，主标由**唯一三重同心圆心 `C = (352, 352)`** 严格推导，并与 Tone UI 的 **Apple G² 连续超椭圆**（`--tone-corner-shape: superellipse(1.75)`）和同心圆角定律（`R_inner = max(2px, R_outer - pad)`）保持一致：
- **外层苹果 G² 连续超椭圆**：`16..496`（`480 × 480`）；
- **内部实心圆角矩形主碑**：`106..406`（`300 × 300`，四角圆角半径 `R_box = 54`）；
- **负空间 90° 同心河道**：恒定等宽 `g = 44`，内凸核圆角 `R_in = 84`、主碑内凹圆角 `R_out = 128`——三段圆弧共用圆心 `(352, 352)`；
- **标志语言**：`FDBase` 采用实心主碑 + **蔚蓝点亮弧形内核**（Light `#006fca` / Dark `#0068c0`）；认证徽章采用 `stroke-width: 40` 的开放圆角框架，保持纯黑白中性极简。

## 2. 色彩与排版系统（Pure Neutral Canvas × Cobalt Accent）

遵循 Tone UI **90 / 9 / 1 克制色彩宪章**（90% 纯白/深黑中性画布 `neutral`、9% 纯墨层级、≤ 1% 原厂 AA 校准 `cobalt` 蔚蓝主题色）：

- **浅色模式（Light）**：画布 `#ffffff`（`--tone-bg`）、卡片 `#ffffff`（`--tone-bg-surface`）、次级凹槽 `#fafafa`（`--tone-bg-subtle`）、主墨 `#09090b`（`--tone-ink` / `--tone-primary`）、主题色蔚蓝 `#006fca`（`--tone-accent` / `--tone-accent-solid`，文本链接 `#1d5796`，柔底 `#f2f6fb`）、次级交互字 `#323236`（`--tone-ink-secondary`）、辅助字 `#505056`（`--tone-ink-muted`）、细边 `#e8e8eb`（`--tone-border`）；
- **深色模式（Dark）**：画布 `#0a0a0b`（`--tone-bg`）、卡片 `#171719`（`--tone-bg-surface`，配 `1px` 顶沿高光 `--tone-specular-top`）、主墨 `#fafafa`（`--tone-ink`）、主题色蔚蓝 `#0068c0`（`--tone-accent` / `--tone-accent-solid`，文本高亮 `#70b8ff`）、次级交互字 `#d4d4d8`（`--tone-ink-secondary`）、辅助字 `#b4b4ba`（`--tone-ink-muted`）、细边 `#262629`（`--tone-border`）；
- **自托管双语字体栈（`@tone/fonts` · 零热链）**：展示标题 `Instrument Sans Variable` + 正文西文 `Inter v4.1 opsz` + 中文默认 `MiSans VF`（可一键切换 `HarmonyOS Sans` / `OPPO Sans 4.0` / `System Native`）+ 代码等宽 `IBM Plex Mono`；严格遵守 `400 / 500 / 600` 三阶字重与 `12px` 字号底线；
- 开源版允许企业通过 [`brand.json`](brand.json) 配置自有工作空间名称与配色主题，但须保留界面中的 `FDBase` / `Powered by FDBase` 版权标识；完整去标白标与 OEM 包装须先取得**宁波星核创智科技有限公司**书面商业授权（详见 [COMMERCIAL_LICENSE.md](../COMMERCIAL_LICENSE.md) 与 [TRADEMARK.md](../TRADEMARK.md)）。官方认证徽章（`FDBase Compatible` / `Works with FDBase`）始终保持纯黑白中性极简，确保与任意主机外观零色差冲突。

## 3. 资产清单

| 文件名 | 用途 |
| :--- | :--- |
| `fdbase-icon-light.svg` / `fdbase-icon-dark.svg` | Web OS / 桌面端浅深双模超椭圆应用图标 |
| `fdbase-mark-light.svg` / `fdbase-mark-dark.svg` | 透明背景裸标（文档、UI 顶栏、硬件机身激光丝印） |
| `fdbase-favicon.svg` | 浏览器自适应深浅模式矢量 Favicon |
| `fdbase-wordmark-light.svg` / `fdbase-wordmark-dark.svg` | 官方横版字标锁定（`FDBase`） |
| `fdbase-wordmark-en-light.svg` / `fdbase-wordmark-en-dark.svg` | 纯英文横版字标（国际站 / 英文文档） |
| `badge-fdbase-compatible-*.svg` / `badge-works-with-fdbase-gold.svg` | 跑通 `fdbase-conformance` 后可佩戴的官方认证徽章 |
| `fdbase-icon-light-1024.png` / `fdbase-icon-dark-1024.png` | macOS `.icns` / Windows `.ico` / 应用商店 1024px 透明母版 |
| `fdbase-icon-512.png` / `fdbase-icon-192.png` | Mobile-First PWA `manifest.webmanifest` 标准图标 |
