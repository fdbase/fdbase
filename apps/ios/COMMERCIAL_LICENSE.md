# FDBase Commercial Licensing Guide / FDBase 商业授权说明

> **版权与商标归属主体（Licensor）**：**宁波星核创智科技有限公司**（Ningbo Xinghe Chuangzhi Technology Co., Ltd.）  
> **适用范围**：FDBase 统一 Monorepo 核心服务端与多端客户端（`server/`、`apps/{web,desktop,ios,android}/`）  
> **官方授权联系**：`business@fdbase.com` · `https://fdbase.com`

---

## 一、大白话边界对照表（免费 vs 商业授权）

FDBase 采用极度克制的 **「Apache-2.0 + 仅 2 条反白嫖护栏（FDBase Open Source License）」** 策略：**对个人、企业内部自用、FDE 独立实施顾问和垂直行业软件商（ISV）最大限度放开——连前台主界面 `Powered by` 水印都不强迫挂；仅拦住多租户商业 SaaS、通用平台竞品套壳与批量 OEM 硬件预装。**

| 使用场景 | 开源版是否免费允许 | 详细说明 |
| :--- | :---: | :--- |
| 个人学习、研究、本机便携单机实例自用 | **永久免费** | 无用户数、无功能时限限制；支持本机便携单机与云端自托管 |
| **单一企业/组织内部私有化部署自用** | **永久免费** | 不限公司规模、内部员工数、部门数与 Space 空间数 |
| **自定义组织名、Logo、登录页、主题与对外门户（前台零水印）** | **永久免费** | 登录页、侧边栏、页脚、对外门户完全允许自由替换客户品牌，**无需挂 `Powered by FDBase`**；仅在「关于 / 帮助（About）」弹窗及 `NOTICE` 保留克制出处即可 |
| **一端多实例连接** | **永久免费** | 同一桌面端/移动端连接多个独立的单租户实例（如本机实例 + 公司实例 + 客户实例），不属于多租户 |
| **第三方开发者 / FDE / 行业 ISV 为单一甲方提供实施、二开与垂直行业方案交付** | **永久免费** | 鼓励基于 FDBase + 插件 / `.fdbpkg` 构建外贸、制造、律所等垂直行业方案并按单租户交付收费，零实施抽成 |
| **基于 `server/crates/fdbase-proto`、`plugins/` SDK、OpenAPI 3.1 或 `.fdbpkg` 规范开发独立插件、连接器与行业包** | **永久免费（纯 Apache-2.0）** | 生态扩展接口采用 **100% 纯 Apache-2.0**，开发者可自由选择开源或闭源商用，永久零传染 |
| **纯无头模式（Headless）接入完全自研前端** | **永久免费（单租户）** | 豁免界面“关于”出处展示（分发代码/二进制时保留 `NOTICE`），仍须遵守单租户与禁竞品/OEM 条款 |
| **多租户 SaaS / PaaS 商业云托管服务** | **须商业授权** | 面向多个独立外部组织提供托管或按租户/账号收费的在线云平台服务 |
| **标准化硬件/软硬件一体机批量 OEM 预装（FDBase Inside）** | **须商业授权** | 将 FDBase 预装进 AI 算力盒子、商用 NAS、行业一体机等硬件产品进行量产商业销售 |
| **更名/重新打包为通用 AI 底座、通用本体或通用低代码竞品平台对外分发** | **须商业授权** | 防止竞品换皮套壳分发（不影响上述垂直行业方案的单租户交付） |
| **深度白标（移除“关于”出处或出独立品牌 iOS/Android App Store 包）** | **须商业授权** | 彻底移除「关于 / 帮助」页出处或定制独立品牌移动端应用商店分发包 |

---

## 二、统一 Monorepo 目录协议分层总览

| 目录 / 仓库 | 适用协议 | 说明 |
| :--- | :--- | :--- |
| `server/`（除 `crates/fdbase-proto/` 外） | **FDBase Open Source License** | Apache-2.0 + 2 条反白嫖商业护栏 |
| `apps/{web,desktop,ios,android}/` | **FDBase Open Source License** | 全端客户端与薄壳（前台零强制水印，仅保留“关于”出处） |
| `server/crates/fdbase-proto/` | **纯 Apache-2.0** | 共享协议与 Wire 契约，零附加条件 |
| `plugins/`（含 `crates/fdbase-plugin-sdk`、社区插件、`templates/`、`themes/`、`registry/`） | **纯 Apache-2.0** | 生态扩展地基，允许任意开源或闭源商用扩展，零传染 |
| `docs/openapi.json` 与 `.fdbpkg` 规范 | **纯 Apache-2.0** | 开放协议与扩展标准 |
| `site/`（官网与边缘分发网关） | **All Rights Reserved** | 宁波星核创智科技有限公司保留所有权利（见 `site/LICENSE`） |
| `fdbase-fitouts`（外部私有商业仓） | **Commercial / Proprietary** | 官方垂直行业商业 `.fdbpkg` 精装包（外贸、制造、律所、家装等） |

---

## 三、商业授权与离线交付原则

我们坚持 **零流氓 DRM、零强制联网遥测** 的企业级体面交付：商业授权与官方 `.fdbpkg` 行业精装包采用纯离线 **Ed25519 签名授权文件（`license.fdblic`）**，支持完全断网的内网私有化环境，且永远不锁死用户数据。

1. **多租户 SaaS / PaaS 商业托管授权**：面向云服务商与平台运营方的商业托管许可；
2. **OEM 硬件一体机预装授权（FDBase Inside）**：适配 ARM64/x86_64 本地 AI 盒子、商用 NAS 与边缘一体机的按台/按年标准化预装授权；
3. **认证交付伙伴计划（Partner Program）与官方 `.fdbpkg` 行业精装包**：获取官方垂直行业精装包分销授权、官网甲方线索推荐、深度白标与原厂技术兜底；
4. **企业级深度定制与 SLA 支持**：独立品牌 iOS/Android 客户端构建签名协助、高阶合规审计与原厂 SLA 维保。

- **商务联系邮箱**：`business@fdbase.com`
- **官方网站**：`https://fdbase.com`
- **法律主体**：宁波星核创智科技有限公司（Ningbo Xinghe Chuangzhi Technology Co., Ltd.）

---

## English Summary

FDBase (`server/` and `apps/{web,desktop,ios,android}/`) is licensed under the **FDBase Open Source License** (Apache License 2.0 with 2 concise anti-free-rider guardrails) by **Ningbo Xinghe Chuangzhi Technology Co., Ltd.**

- **Free forever (Zero Front-End Watermark)**: Personal use (including portable local instances), single-organization internal enterprise deployments (unlimited users & Spaces), connecting one client to multiple single-tenant instances, full front-end branding customization (no `Powered by FDBase` banner required on login/headers/footers/portals—only a quiet attribution in the **About / Help** dialog and `NOTICE`), single-customer consulting/deployment, vertical industry ISV single-tenant delivery, and building open-source or proprietary extensions via the **pure Apache-2.0** SDK & ecosystem (`server/crates/fdbase-proto/`, `plugins/`, `docs/openapi.json`, `.fdbpkg` spec).
- **Commercial license required only for**: Multi-tenant SaaS/PaaS commercial hosting, mass OEM hardware/software appliance pre-installation, repackaging as a competing general-purpose AI/low-code platform, deep white-labeling removing About/NOTICE attribution or custom-branded app store builds, and official proprietary vertical `.fdbpkg` fit-outs (`fdbase-fitouts`) & vendor SLAs.

Contact `business@fdbase.com` for commercial licensing inquiries.
