# FDBase Commercial Licensing Guide / FDBase 商业授权说明

> **许可方（Licensor）**：**FDBase**  
> **适用范围**：FDBase 统一 Monorepo 核心服务端与多端客户端（`server/`、`apps/web/`、`apps/desktop/`、`apps/ios/`、`apps/android/`）  
> **官方授权联系**：`business@fdbase.com` · `https://fdbase.com`

---

## 一、使用场景对照表（免费 vs 商业授权）

FDBase 采用分层开源许可模式（**FDBase Open Source License**，基于 Apache License 2.0 并附带两项商业边界条款）：个人使用、单一组织内部自托管、单客户交付及垂直行业单租户方案均免费；商业授权仅面向多租户托管服务、通用平台重新包装、硬件 OEM 批量预装及深度白标场景。

| 使用场景 | 开源版是否免费允许 | 说明 |
| :--- | :---: | :--- |
| 个人学习、研究与本机便携单机实例自用 | **免费** | 无用户数与时长限制；支持本机便携单机与云端自托管 |
| **单一企业/组织内部私有化部署自用** | **免费** | 不限公司规模、内部用户数、部门数与 Space 数量 |
| **自定义组织名称、Logo、登录页、主题与对外门户** | **免费** | 可自由替换为自有品牌，无需在主界面展示 `Powered by FDBase`；仅需在「关于 / 帮助」页面及 `NOTICE` 保留原始出处 |
| **单客户端连接多个独立单租户实例** | **免费** | 同一桌面端或移动端连接多个独立单租户实例不构成多租户 |
| **第三方开发者 / 集成商 / 行业 ISV 单客户私有化交付** | **免费** | 支持基于 FDBase 与插件 / `.fdbpkg` 构建垂直行业方案，按单租户形式向终端客户交付并收取服务或项目费用 |
| **基于 `server/crates/fdbase-proto`、`plugins/` SDK、OpenAPI 3.1 或 `.fdbpkg` 规范开发独立扩展** | **免费（纯 Apache-2.0）** | 协议与扩展生态采用纯 **Apache License 2.0**，支持开源或闭源商用，无传染性 |
| **纯无头模式（Headless）接入独立自研前端** | **免费（单租户）** | 豁免界面“关于”出处展示（分发代码或二进制时保留 `NOTICE`），仍须遵守单租户、非通用平台包装及非 OEM 条款 |
| **多租户 SaaS / PaaS 商业云托管服务** | **须商业授权** | 面向多个独立外部组织提供托管或按租户/账号收费的在线云平台服务 |
| **标准化硬件 / 软硬件一体机批量 OEM 预装（FDBase Inside）** | **须商业授权** | 将 FDBase 预装至 AI 算力设备、商用 NAS 或行业一体机等硬件产品进行批量商业销售 |
| **更名或重新包装为通用 AI 基座、通用本体或通用低代码平台对外分发** | **须商业授权** | 适用于以通用开发平台形态对外重新包装分发（不影响上述垂直行业方案的单租户交付） |
| **深度白标（移除“关于”与 `NOTICE` 出处，或独立品牌应用商店打包）** | **须商业授权** | 彻底移除「关于 / 帮助」页出处或定制独立品牌 iOS/Android 应用商店分发包 |

---

## 二、Monorepo 目录许可分层

| 目录 / 仓库 | 适用协议 | 说明 |
| :--- | :--- | :--- |
| `server/`（除 `crates/fdbase-proto/` 外） | **FDBase Open Source License** | Apache License 2.0 + 附加商业条款 |
| `apps/web/`、`apps/desktop/`、`apps/ios/`、`apps/android/` | **FDBase Open Source License** | 全端客户端（仅在「关于 / 帮助」与 `NOTICE` 保留出处） |
| `server/crates/fdbase-proto/` | **Apache License 2.0** | 共享协议与 Wire 契约 |
| `plugins/`（含 `crates/fdbase-plugin-sdk`、社区插件、`templates/`、`themes/`、`registry/`） | **Apache License 2.0** | 扩展生态与 SDK，无附加限制 |
| `docs/openapi.json` 与 `.fdbpkg` 规范 | **Apache License 2.0** | 开放 API 契约与扩展规范 |
| `site/`（官方网站与发布分发网关） | **All Rights Reserved** | 保留所有权利（见 `site/LICENSE`） |
| `fdbase-fitouts`（独立商业精装仓） | **Commercial / Proprietary** | 官方垂直行业商业 `.fdbpkg` 解决方案包 |

---

## 三、商业授权与交付方式

商业授权与官方 `.fdbpkg` 行业解决方案包支持纯离线 **Ed25519 签名授权文件（`license.fdblic`）**，完全适配内网断网私有化环境，不强制联网校验，且保障客户数据始终可读可导出。

1. **多租户 SaaS / PaaS 商业托管授权**：面向云服务商与平台运营方的商业托管许可；
2. **OEM 硬件预装授权（FDBase Inside）**：适配 ARM64/x86_64 边缘计算设备、商用 NAS 与行业一体机的标准化预装许可；
3. **合作伙伴计划与官方 `.fdbpkg` 行业解决方案包**：面向系统集成商与垂直行业伙伴的方案分销授权与技术支持；
4. **企业级定制与原厂 SLA**：深度白标、独立品牌移动端构建支持与企业级运维保障。

- **商务联系邮箱**：`business@fdbase.com`
- **官方网站**：`https://fdbase.com`

---

## English Summary

FDBase (`server/` and `apps/{web,desktop,ios,android}/`) is licensed under the **FDBase Open Source License** (Apache License 2.0 with Additional Conditions).

- **Free to use**: Personal use (including portable local instances), single-organization internal deployments (unlimited users and Spaces), connecting one client to multiple single-tenant instances, full UI branding customization (only quiet attribution in the **About / Help** dialog and `NOTICE`), single-customer consulting/deployment, vertical industry ISV single-tenant delivery, and open-source or proprietary extensions built on the **pure Apache-2.0** SDK and ecosystem (`server/crates/fdbase-proto/`, `plugins/`, `docs/openapi.json`, `.fdbpkg` spec).
- **Commercial license required for**: Multi-tenant SaaS/PaaS commercial hosting, mass OEM hardware/software appliance pre-installation, repackaging as a standalone general-purpose AI/ontology/low-code platform, deep white-labeling removing About/`NOTICE` attribution or custom-branded app store builds, and official proprietary vertical `.fdbpkg` packages (`fdbase-fitouts`) & vendor SLAs.

Contact `business@fdbase.com` for commercial licensing inquiries.
