# FDBase Commercial Licensing Guide / FDBase 商业授权说明

> **版权与商标归属主体（Licensor）**：**宁波星核创智科技有限公司**（Ningbo Xinghe Chuangzhi Technology Co., Ltd.）  
> **适用范围**：`fdbase/fdbase`（服务端与 Web 控制台）、`fdbase/desktop`（桌面客户端与边缘运行时）、`fdbase/ios`（iOS 纯原生客户端）、`fdbase/android`（Android 纯原生客户端）  
> **官方授权联系**：`business@fdbase.com` · `https://fdbase.com`

---

## 一、大白话边界对照表（免费 vs 商业授权）

FDBase 采用与 Dify / FastGPT 同源的 **「改良版 Apache-2.0（FDBase Open Source License）」** 架构：让个人与单一企业内部免费、安心地使用全部核心开源能力，同时保留品牌标识、多租户 SaaS 与竞品/OEM 转售的商业授权边界。

| 使用场景 | 开源版是否免费允许 | 详细说明 |
| :--- | :---: | :--- |
| 个人学习、研究、评估、本地部署 | **免费允许** | 无用户数、无功能时限限制；支持通过 `fdbase local up` 与 `deploy/compose/docker-compose.personal.yml` 轻量化一键部署 |
| **单一企业/组织内部私有化部署自用** | **免费允许** | 不限公司规模、内部员工数、部门数与 Space 空间数，须保留官方品牌与版权标识 |
| **单租户对外阅读门户（Public Portal）与受限外部访客协作** | **免费允许（单租户豁免）** | 单一企业或个人在自有单租户实例内发布公开文档/对外阅读门户（`/api/v1/public/portal/*`），或邀请外部客户/合作伙伴作为受限访客查看与协同，不构成多租户 SaaS；门户页面须保留 `Powered by FDBase` 标识 |
| **个人换肤 / 主题外观定制（Theme）与组织名称展示** | **免费允许** | 可自由切换官方或社区主题皮肤（纯 CSS Token 配色/字体/密度/深浅模式）并配置自有组织名称与空间图标，须完整保留官方 `FDBase` / `Powered by FDBase` 品牌与版权标识 |
| **第三方开发者 / 实施机构为单一甲方提供部署、二开、行业定制与技术咨询** | **免费允许** | 鼓励 FDE、独立顾问与实施团队收取实施/定制/维护服务费，须在官方 UI 中保留 `FDBase` / `Powered by FDBase` 标识 |
| **基于官方 Apache-2.0 SDK（`pkg/extsdk` / `sdk/ts` / `sdk/python`）或 `.fdbpkg` 规范开发独立插件、连接器、行业模板** | **免费允许** | SDK 与协议层采用纯 **Apache-2.0**，开发者可自由选择开源或闭源商用，零传染 |
| **纯无头模式（Headless）调用 OpenAPI 3.1 / MCP / OSDK 接入完全自研前端** | **免费允许（单租户）** | 不使用官方 `web/` / 桌面端 / 移动端界面时，豁免前端 Logo 标识条款；仍须遵守单租户及禁竞品转售条款 |
| **去除、隐藏或替换 `FDBase` Logo / `Powered by FDBase` 标识（商业去标白标）** | **须购买商业授权** | 包括移除、遮挡或完全替换登录页、页脚、对外阅读门户、关于页或桌面/移动客户端中的 FDBase 品牌与版权信息（区分于上方免费主题换肤） |
| **多租户 SaaS / 商业云托管服务** | **须购买商业授权** | 开源版仅定位于单企业私有化（单一 Organization 边界），禁止向多个独立外部组织提供托管或按账号/租户收费的在线服务 |
| **更名/重新打包为通用 AI 底座、低代码平台或 OEM 软硬件一体机对外转售** | **须购买商业授权** | 防止未经授权的竞品化套壳分发与 OEM 商业销售 |

---

## 二、全组织仓库协议分层总览

| 仓库 / 目录 | 开源协议 | 说明 |
| :--- | :--- | :--- |
| `fdbase/fdbase`（核心服务端与 Web 控制台） | **FDBase Open Source License** | Apache-2.0 + 商业附加条款 |
| `fdbase/desktop`（桌面客户端与 Rust Edge） | **FDBase Open Source License** | Apache-2.0 + 商业附加条款 |
| `fdbase/ios`（iOS 纯原生端） | **FDBase Open Source License** | Apache-2.0 + 商业附加条款 |
| `fdbase/android`（Android 纯原生端） | **FDBase Open Source License** | Apache-2.0 + 商业附加条款 |
| `fdbase/fdbase` 下的 `server/pkg/extsdk`、`sdk/ts`、`sdk/python` | **纯 Apache-2.0** | 生态扩展地基，允许任意开源或闭源商用扩展 |
| `fdbase/plugins`、`fdbase/templates`、`fdbase/registry` | **纯 Apache-2.0** | 官方外部代码插件矩阵、零代码模板/主题包与 Ed25519 签名静态索引源 |
| `fdbase/workspace-suite`（可选垂直办公套件） | **纯 Apache-2.0** | 外迁的可选办公扩展套件（`calendar`/`meetings`/`projects`/`hub-chat`） |
| `fdbase/open-office-kit`（宿主无关文档 IR 与双向转换库） | **纯 Apache-2.0** | 宽松许可文档 IR（`fdb.docir/v2`）、双向转换与富交互创作开源组件 |
| `fdbase/site`（官网与品牌资产/边缘分发网关） | **All Rights Reserved** | 宁波星核创智科技有限公司保留所有权利 |

---

## 三、如何获取商业授权（Commercial License）

如需以下任意商业授权或企业级服务，请联系 **宁波星核创智科技有限公司**：

1. **商业白标授权（White-Label License）**：合法移除或完全替换 Web 端、桌面端与移动端中的 FDBase 品牌与版权标识；
2. **多租户 SaaS / OEM / 转售授权**：面向多外部组织提供云托管服务、嵌入自有商业软件平台或打包 OEM 软硬件一体机销售；
3. **企业级商业行业精装包（`.fdbpkg`）与原厂定制交付**：深度垂直行业解决方案包、重型企业 ERP 连接器与原厂 SLA 维保支持。

- **商务联系邮箱**：`business@fdbase.com`
- **官方网站**：`https://fdbase.com`
- **法律主体**：宁波星核创智科技有限公司（Ningbo Xinghe Chuangzhi Technology Co., Ltd.）

---

## English Summary

FDBase (`fdbase/fdbase`, `fdbase/desktop`, `fdbase/ios`, and `fdbase/android`) is distributed under the **FDBase Open Source License** (Apache License 2.0 with Additional Conditions) by **Ningbo Xinghe Chuangzhi Technology Co., Ltd.**

- **Free to use**: Personal use, single-organization internal enterprise self-hosting (unlimited internal users/Spaces), single-tenant public reading portals (`/api/v1/public/portal/*`) & scoped external guest collaboration (with `Powered by FDBase` preserved), custom themes/skins (pure CSS token theming & organization name while keeping official branding intact), single-client deployment & consulting services (with official branding preserved), headless API usage without official frontends (single-tenant), and building open-source or proprietary external extensions via the pure **Apache-2.0** SDKs and ecosystem repos (`server/pkg/extsdk`, `sdk/ts`, `sdk/python`, `fdbase/plugins`, `fdbase/templates`, `fdbase/registry`, `fdbase/workspace-suite`, `fdbase/open-office-kit`).
- **Commercial license required**: Removing, hiding, or replacing `FDBase` / `Powered by FDBase` branding in official UIs or public portals (commercial white-labeling, distinct from free theming/skinning), operating multi-tenant SaaS or hosted cloud services for multiple independent organizations, or repackaging/reselling FDBase as a competitive platform or OEM appliance.

Contact `business@fdbase.com` for commercial licensing inquiries.
