# FDBase 百倍优化更新、版本探查、部署推送与安全回滚架构研究与决策文档

> **文档性质**：开源生态实证调研 × FDBase 代码库深度审计 × 终极架构决策记录（ADR）与分阶段落地路线图  
> **目标对象**：FDBase（Apache-2.0，Go 1.26 + React 19 + PostgreSQL 17/`pgvector` + Electron/Rust `fdbase-edge`），当前基线版本 `VERSION = 0.3.0`  
> **覆盖形态**：4 类服务端部署形态（Docker Compose / 1Panel / CasaOS、Linux `systemd` + Pigsty PG17、Kubernetes Helm、OEM Cloud-init 硬件一体机）+ 1 类桌面端（Electron + Rust `fdbase-edge`）+ 政企气隙内网离线环境

---

## 第 1 章：执行摘要与核心判断

### 1.1 一页纸核心结论

#### 1. FDBase 要不要做系统更新、版本探查与推送体系？
**必须做，而且是高 ROI 的核心产品竞争力。** 对企业级自托管 AI 工作台而言，版本滞后直接带来三类高成本事故：高危 CVE 漏洞长期暴露、桌面端与服务端协议漂移断连、以及运维人员因升级恐惧（怕丢 PG17 数据、怕把一体机升成砖）拒绝升级导致生态碎片化。同时，FDBase 已经具备 `VERSION` 单一真源、10 大官方消息通道（3 内置 + 7 Tier-C 插件）、HMAC Webhook、`BackupManager`、`/api/v1/readyz` 迁移探针、Cloudflare Workers 官网 `fdbase.com` 与 Electron `electron-updater` 依赖——**70% 的底座零件已经就位，补齐控制面与执行解耦即可撬动百倍运维体验跃升**。

#### 2. 为什么绝对不能直接照搬 `Wei-Shaw/sub2api` 的“应用内一键覆盖二进制”？
`sub2api` 的进程级热重载（`graceful/` FD 继承）与 `X-Sub2api-Boot-Id` 重启探测极具参考价值，但将其核心更新模式直接照搬到 FDBase 会直接触发 **4 个结构性冲突**：
- **与 FDBase 物理安全红线正面冲突**：`fdbased` 在 Linux `systemd`/OEM 下锁定于 `User=fdbased (10001)` + `ProtectSystem=strict`（仅 `/var/lib/fdbase` 可写），在容器与 K8s 下锁定于非 root `10001` + `cap_drop: [ALL]` + `no-new-privileges:true` + 零 `docker.sock`。`fdbased` 进程**既无权限、也绝不应**自我覆写 `/usr/local/bin/fdbased`（`sub2api` 在非 root Docker 容器中已因此触发官方部署 100% `permission denied` 的真实线上事故 **Issue #8467**）。
- **数据库复杂度量级不同**：FDBase 拥有 **65 张业务与基础设施 PG17 表**（含 `pgvector` 向量列、分区表与 Vault 加密列）。`sub2api` 允许管理员一键回滚最近 3 个历史版本二进制却不做 Schema 兼容校验与 `pg_dump` 强门禁，在生产多表 PG17 场景下极易引发“旧代码写坏新库”的灾难。
- **单源 GitHub 与 Fail-Open 校验不满足企业合规**：`sub2api` 硬编码直连 GitHub 导致国内服务器大面积更新失败（**#6177 / #5291**），且 `checksums.txt` 曾默认 fail-open（**#7672**），无非对称密码学签名，无法支撑 OEM 与政企气隙内网。
- **多形态与端云协同缺失**：FDBase 需要同时覆盖 4 类服务端形态 + 强绑定 Rust `fdbase-edge` 的 Electron 桌面端，必须具备**部署形态感知分流**与**服务端驱动的桌面兼容门禁**。

#### 3. 什么才是 FDBase 百倍优化的终极范式？
**核心哲学：彻底解耦「控制面感知、验签与推送（Awareness & Push）」与「宿主机/编排器原子执行与回滚（Execution & Rollback）」。**

| 架构支柱 | 百倍优化核心设计 | 解决的核心痛点 |
| :--- | :--- | :--- |
| **1. 静态边缘发布控制面** | `https://fdbase.com/releases/manifest.json`（独立 CF Workers/R2 路由，不耦合官网 SPA）+ 国内镜像 + GitHub 固定 Tag 兜底 + 企业私源 | 彻底告别 `api.github.com` 60 req/h 限流与国内断连；支持零遥测确定性灰度、30 秒 `yanked` Kill-Switch、多跳升级 DAG |
| **2. 双轨零信任供应链** | **轨道 A**：Sigstore Cosign Keyless + SLSA L3 + SPDX SBOM（云原生/K8s）<br>**轨道 B**：Go 标准库 `crypto/ed25519` 分层 Root/Release 密钥 + `seq` 防回滚 + `expires_at` 防冻结（纯离线/零 CGO/Fail-Closed） | 镜像站只提供带宽不提供信任；彻底堵死 CDN 劫持、降级攻击、冻结攻击与气隙 U 盘投毒 |
| **3. 五态差异化原子执行** | 运行时自动识别 `docker` / `1panel` / `casaos` / `systemd` / `helm` / `oem`（叠加正交开关 `FDBASE_OFFLINE_MODE=true`）；**零 `docker.sock`、零破坏 `ProtectSystem=strict`** | 容器走宿主机 `fdbase-upgrade` 与应用商店；systemd/OEM 走 `/opt/fdbase` 原子 `rename(2)` 软链 + Socket 激活极小 `fdbase-updater`；K8s 走 OCI Helm + Pre-Upgrade Job；桌面走 `.blockmap` 差分 + 内网 Server 代理 |
| **4. PG17 65 表安全护栏** | 补齐 8 模块 `Direct()` 与全局锁 + **Expand-and-Contract** 双向兼容 + CI SQL Lint + 启动期 Schema 守卫 + 强制真实 `pg_dump` | 95% 升级支持“纯代码秒级无损回滚”，杜绝“假备份”与“旧代码写坏新库” |
| **5. 高信噪比零遥测推送** | Admin-Only 四级分层 UX（不打扰普通成员）+ 复用现有 10 大 IM/Email 通道 + HMAC Webhook + Prometheus 指标 + `OFFLINE_MODE` 硬熔断 | 不弹广告、不错过 Critical CVE、0 字节隐私数据出站 |
| **6. 维护者 1-Command 发版** | `make release VERSION=x.y.z` 本地切版 → CI 全自动多构筑、双轨验签、原子发布、商店同步 PR、冒烟验收；`make yank` 30 秒止损 | 消除手工发版漏同步与版本漂移，发版错误率趋近于零 |

### 1.2 全局架构全景图

```mermaid
flowchart TD
    subgraph M["1. 维护者 1-Command 发版流水线"]
        M1["make release / make yank"] --> M2["GitHub Actions (release.yml / desktop-release.yml)"]
        M2 --> M3["轨道 A: Cosign Keyless + SLSA L3 + SBOM"]
        M2 --> M4["轨道 B: 离线 Root 签发 Release Ed25519 签名"]
    end

    subgraph CP["2. 静态边缘发布控制面 (零动态后端 / 零遥测)"]
        CP1["主源: fdbase.com/releases/manifest.json (CF Workers + R2)"]
        CP2["国内加速: cn-releases.fdbase.com (同字节签名镜像)"]
        CP3["兜底源: GitHub Releases 固定 Tag + GHCR OCI"]
        CP4["企业私源: 内网 Nginx/MinIO 或离线 .fdbpkg"]
        CP5["应用商店自动 PR: 1Panel & CasaOS AppStore"]
    end

    subgraph AW["3. FDBase 控制面感知层 (UID 10001 / 纯 Go 只读安全边界)"]
        AW1["单主轮询与离线 Ed25519 验签 (seq 防回滚 + expires_at)"]
        AW2["本地盐确定性灰度 + 多跳 DAG 求解 + 迁移风险评估"]
        AW3["Admin 四级 UX + 10 大通道卡片 + HMAC Webhook + /metrics"]
        AW1 --> AW2 --> AW3
    end

    subgraph EX["4. 五大形态特权分离执行层 (原子升级与自动回滚)"]
        EX1["Docker Compose: 宿主机 fdbase-upgrade (零 docker.sock + 真 pg_dump)"]
        EX2["Linux systemd / OEM: /opt/fdbase 原子软链 + Socket 激活 fdbase-updater"]
        EX3["Kubernetes: OCI Helm + Pre-Upgrade 备份/迁移 Job + helm --atomic"]
        EX4["Electron 桌面 + Rust edge: .blockmap 差分 + Server 内网代理 + 能力门禁"]
        EX5["气隙内网: OFFLINE_MODE 硬熔断 + .fdbpkg (tar.zst) 流式验签导入"]
    end

    M4 --> CP1
    M4 --> CP2
    M3 --> CP3
    M2 --> CP5
    CP1 -.->|"纯静态 GET + ETag 304"| AW1
    CP2 -.->|"CN 镜像加速"| AW1
    CP3 -.->|"海外兜底"| AW1
    CP4 -.->|"内网/离线"| AW1
    AW2 -->|"生成精确命令 / 预检"| EX1
    AW2 -->|"SO_PEERCRED Unix Socket + SSE"| EX2
    AW2 -->|"Helm/GitOps 摘要"| EX3
    AW2 -->|"/api/v1/capabilities 版本门禁"| EX4
    AW2 -->|"离线包解析与验签"| EX5
```

---

## 第 2 章：市面主流开源方案深度调研（实证对标）

本章基于对 `Wei-Shaw/sub2api` `main` 分支源码及真实 GitHub Issues/PRs 的逐行核查，结合 **17 款主流开源自托管与桌面更新标杆项目**的横向对比，提炼出行业高置信度共识与反模式清单。

### 2.1 重点拆解：`Wei-Shaw/sub2api` 源码亮点与 5 大真实线上踩坑

`Wei-Shaw/sub2api`（Go + Vue 3 + PostgreSQL + Redis AI API 网关）在 Go 自托管项目中实现了一套极为激进的在线自更新体系，核心模块集中在 `update_service.go`（767 行）、`system_handler.go`、`graceful/` 进程热重载包与前端 `VersionBadge.vue`。

#### A. 值得 FDBase 精准吸收的 4 个工程亮点
1. **进程级蓝绿热重载与 FD 继承（`backend/internal/server/graceful/`）**：
   - 主进程在 Unix 下作为轻量 Supervisor 常驻（保住 PID 1 / systemd `MainPID`），通过 `cmd.ExtraFiles` 向子 Worker 确定性透传 3 个 FD：`FD 3`（监听 Socket）、`FD 4`（控制读管道 `DRAIN`/`SHUTDOWN`）、`FD 5`（事件写管道 `READY`/`RELOAD`）。
   - **底层避坑精髓**：启动前用原始 `syscall.Open("/dev/null")` 补齐缺失的 FD 0/1/2 防止偏移；通过 `SyscallConn().Control` + `syscall.Dup` 复制监听 FD 以**保留 `O_NONBLOCK`**（规避 Go `(*net.TCPListener).File()` 将 Socket 切回阻塞模式拖死活跃 Worker 的经典 Bug）；新 Worker 上报 `READY` 后，旧 Worker 停止 `Accept` 并等待 **250ms `HandoffGraceWindow`** 再优雅排空长 SSE 流（保住 AI 流式输出不断流）；拉起新旧二进制前先执行 `--graceful-check` 协议探测实现向后兼容。
2. **分布式租约锁与异步防超时隔离（`system_handler.go`）**：
   - 更新与回滚操作均包裹在基于数据库幂等表的 `SystemOperationLockService`（30s 租约 + 每 10s 自动续约）中，防止管理员双击或并发操作踩踏磁盘。
   - 使用 `context.WithoutCancel(ctx)` 附加 15 分钟超时执行后台更新，摆脱浏览器与 Nginx 反代短超时上下文。
3. **同文件系统两步原子交换 + 运行前预检（`update_service.go`）**：
   - 在可执行文件同目录 `exeDir` 下创建临时目录（规避跨挂载点 `os.Rename` 报 `EXDEV`），解压前用 `io.LimitReader` 限制 500MB 防炸弹、拒绝 `..` 防 Zip Slip，替换前调用 `VerifyBinaryRunnable` 校验 ELF/Mach-O/PE 与 CPU 架构，再执行两步原子交换并保留 `.backup`。
4. **基于 `X-Sub2api-Boot-Id` 的防伪就绪轮询（`VersionBadge.vue`）**：
   - 重启期间旧 Worker 排空时仍会对 `/health` 返回 `200 OK`。前端在重启前记录旧 `boot_id`，每 500ms 轮询 `/health`（`cache: 'no-store'`），**必须同时满足 `status === 'ok'` 且响应头 `x-sub2api-boot-id !== previousBootId`** 才刷新页面，彻底避免命中旧进程或反代 502 页面。

#### B. 必须引以为戒的 5 大真实生产踩坑

| 故障编号 | 真实 GitHub Issue / PR | 源码级根因分析 | 生产后果与对 FDBase 的硬启示 |
| :--- | :--- | :--- | :--- |
| **坑 1：Docker 非 root 权限炸裂与容器不可变性破坏** | **Issue #8467** (Open)<br>**PR #8687** | `Dockerfile` 同样硬编码 `-X main.BuildType=release` 且创建 uid `1000` 用户 `sub2api`，但 `WORKDIR /app` 归属 `root`。`update_service.go` 执行 `os.MkdirTemp("/app", ...)` 第一步即触发 `permission denied` | **官方 Docker 部署下“一键更新”100% 失败**；即便把 `/app` 改可写，容器重建仍会回退旧镜像并造成 K8s 多副本版本分裂。**启示：必须按部署形态严格分流，容器内严禁二进制自覆写。** |
| **坑 2：校验和默认 Fail-Open 且无非对称签名** | **PR #7672** | `update_service.go:245` 使用 `if checksumURL != ""` 判断——若 Release 资产缺失 `checksums.txt`，更新器**静默跳过校验直接安装**；且同源 SHA-256 无法防御账号或下载源投毒 | 供应链防护形同虚设。**启示：验签必须 Fail-Closed，且以编译期内置的离线 Root 公钥为信任锚点，而非域名白名单。** |
| **坑 3：硬编码 GitHub 域名致国内服务器无法更新** | **Issues #6177, #5291** (Open) | `validateDownloadURL()` 硬编码仅允许 `github.com` / `objects.githubusercontent.com`；直连 `api.github.com` 面临 60 req/h 限流与中国大陆云主机高频超时 | 国内自托管客户更新功能大面积瘫痪。**启示：信任来自 Ed25519 签名而非域名白名单，必须提供全球主源 + 中国大陆镜像 + 私有内网源。** |
| **坑 4：同步 HTTP 请求下载触发 30–60s 反代超时** | **Issue #4504** (Closed) | 早期 `PerformUpdate` 透传 HTTP 请求 `Context`，Nginx/CF/axios 默认 30–60s 超时直接切断慢网下载，报 `context canceled` | 虽然现已用 `WithoutCancel` 缓解，但同步 POST 阻塞仍非最佳实践。**启示：升级任务应立即返回 `202 Accepted` + `job_id`，通过 SSE / 轮询推送阶段进度。** |
| **坑 5：无 PG 迁移回滚护栏 & 非 Linux 假重启成功** | `migrations/README.md`<br>**PR #8233 / #8058** | PG 迁移前向不可逆，但 UI 允许一键回滚最近 3 个旧版本二进制，既无 `pg_dump` 强制快照也无 Schema 兼容校验；此外 `restart_other.go` 在非托管平台直接返回 `nil` 触发前端假重启倒计时 | 跨迁移回滚导致旧代码读写新库静默损坏或崩溃；非托管平台欺骗管理员。**启示：必须内置启动期 Schema 守卫、强制真实 `pg_dump`、不支持自动重启的环境诚实返回 `501` 与手工指令。** |

---

### 2.2 17 款开源标杆四大流派全景对比表（8 维度矩阵）

下表将调研的 17 款代表性开源方案按四大原型归类，横向比较 8 大关键工程维度：

| 流派 / 项目 | 上游源与抗限流 | 推送体验与外部通道 | 升级执行机制 | DB 安全与回滚 | 供应链验签 | 气隙内网支持 | 端云兼容 | 适用场景与核心借鉴点 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **【A. 单二进制/Go】**<br>**PocketBase** | 原 GitHub API（2026 迁至自建 BugStage） | CLI 交互提示 | `pocketbase update` 两步 `os.Rename`；**内置 Docker/NixOS 检测拦截** | `--backup` 默认备份 SQLite，失败自动还原 `.old` 二进制 | 仅 HTTPS（无签名/强校验） | 弱 | Web 同包 | **借鉴**：自动检测容器环境防误操作 + 与备份强耦合 |
| **Gitea / Forgejo** | 被动版本检查与公告 | 管理页提示 | 人工替换二进制 / 镜像 / Helm | **启动期 Schema 版本守卫**：旧程序遇高版本库直接拒启，禁自动降级 | GPG + SHA-256 | 强（全手动） | Web/Git 协议 | **借鉴**：宁可拒绝启动、绝不带病写坏 PostgreSQL |
| **Tailscale (`distsign`)** | 自建 `pkgs.tailscale.com`（`stable`/`rc`/`unstable`） | CLI + 管理台 | 按平台分派（APT/DNF/静态替换），支持自动策略 | 无状态控制面分离 | **行业标杆**：内置离线 Root 公钥 → 动态签名公钥（Ed25519 + 后量子 ML-DSA-87） | 强（离线公钥） | 协议协商 | **借鉴**：仅 ~680 行 Go 实现 TUF 级防篡改与无感密钥轮换 |
| **1Panel v2** | 国内/海外双 CDN（`fit2cloud.com` / `1panel.pro`） | 面板红点 + 日志 | **Core/Agent 拆包** + 500MB 磁盘预检 + 备份后分步覆盖 | 4 阶段 `handleRollback` 自动逆序还原 + **`1pctl restore` 宿主逃生舱** | HTTPS + 校验和 | 强（`IsOffline` 开关） | Web 同包 | **借鉴**：双 CDN 国内体验、500MB 预检与 UI 挂死时的 CLI 急救舱 |
| **Caddy** | `caddyserver.com/api/download` | CLI | `ReadBuildInfo()` 自省插件后云端重编并原子替换 | 无数据库（`--keep-backup`） | HTTPS + 校验和 | 不适用（依赖云编译） | 无独立端 | 仅适合无状态单二进制，私有/离线/容器不可用 |
| **【B. AI/企业平台】**<br>**Open WebUI** | GitHub Releases API | 后台弹窗提示 | **官方禁止容器内自替换**，要求固定 tag Compose `pull && up -d` | Alembic 前向迁移，文档要求升级前备份数据卷 | OCI 镜像 | 强（`ENABLE_VERSION_UPDATE_CHECK=false`） | Web 同镜像 | **借鉴**：容器不可变红线与一键关闭外呼开关 |
| **Dify (`difyctl`)** | 控制台提示 + CLI 独立探测 | 后台提示 | Compose / Helm + `flask db upgrade` 串行前向迁移 | 明确反对仅回滚镜像（Alembic 修订树崩溃），须 `pg_dump` 恢复 | OCI 镜像 | 强（私仓 + 关遥测） | **`difyctl` 三态裁决 + HTTP `426`** | **借鉴**：`compatible` / `too_old` / `too_new` 强契约门禁 |
| **Immich** | GitHub API + 独立 **`announcements.immich.app`** | 后台通道订阅 + 破坏性公告 | Compose 固定 SemVer tag，先读 Breaking 再升级 | PG + 向量扩展变更需手工分步迁移 | OCI 镜像 | 中（可关检查） | **反面教训**：移动端先于服务端升级直接断连 | **借鉴**：独立破坏性公告流；**警示**：桌面/移动端必须受服务端兼容约束 |
| **n8n** | 自有轻量端点 `api.n8n.io/api/versions/<cur>` | 安全漏洞分级横幅 | Docker / Helm / npm 手动或 GitOps | TypeORM 前向迁移 + 工作流历史快照 | OCI / npm | 强（支持重写 `ENDPOINT` 指私服） | 节点 `typeVersion` 向后兼容 | **借鉴**：返回含安全等级的聚合版本摘要 + 自定义内网 Endpoint |
| **New API / One API** | GitHub Releases | 后台版本号展示 | Compose / systemd 手动替换 | GORM `AutoMigrate` 前向只增，无内置回滚护栏 | OCI / SHA-256 | 强（无强外呼） | OpenAI 兼容协议 | 轻量化但缺少企业级备份回滚与安全通知体系 |
| **【C. 容器/K8s/一体机】**<br>**ZimaOS / CasaOS** | 分批灰度 OTA + GitHub AppStore 清单 | Dashboard 角标 | **双层解耦**：OS 层 **RAUC A/B 只读根分区** + 应用层 Compose 商店 | OS 启动失败由 Bootloader 自动回切旧槽；数据隔离在 `/DATA/` | `.raucb` 签名包 | 强（`.ota/offline/` 离线投放目录） | Web 管理台 | **借鉴**：一体机防变砖的 A/B 不可变槽位 + 离线投放目录范式 |
| **Umbrel (`umbrelOS`)** | 自有 OTA 通道 | `Settings > Software update` | A/B 只读系统分区 OTA + 独立 App Store | 启动失败自动回切旧分区 | **离线 Root + 多方硬件密钥仲裁 + 防降级** | 中 | Web 管理台 | **借鉴**：离线根密钥与防降级校验是硬件盒子安全基石 |
| **Komodo / Portainer** | 镜像 Digest 轮询 / Git Webhook | Komodo 内置 Alerter / Webhook | 区分只读探测与自动重部署，承接 GitOps Stack | 依赖外部备份与固定版本 tag | OCI 仓 | 强（全自托管） | Web 管理台 | **借鉴**：FDBase Compose 模板应兼容其 Stack 变量规范与 Webhook |
| **Diun / Argus** | 镜像 Digest / Release 正则监控 | **Diun 20+ 通道 / Argus Shoutrrr** | **纯通知/审批触发，绝不擅自改运行容器** | 零变更风险 | N/A | 强（可指私仓） | N/A | **借鉴**：通知与执行分离；FDBase 官方 Compose 应预置标准 OCI/Diun Labels |
| **Watchtower** | 定时轮询镜像仓（**原仓已于 2025-12-17 正式归档**） | Shoutrrr | 盲目 `pull` 并重启容器 | **无回滚、无 DB 迁移感知** | 无 | 弱 | N/A | **明确弃用**：有状态 PG 栈配合 `:latest` 是凌晨宕机头号杀手 |
| **Renovate + ArgoCD/Flux + Helm** | 自动化扫描 OCI/Chart/Compose 提 PR | Git PR + 通知控制器 | 人工 Merge → GitOps 同步 → **`helm upgrade --atomic`** | `--atomic` 失败自动回滚 K8s 资源，配合 Pre-Upgrade Job | **Cosign/Sigstore OCI 原生验签** | 强（`skopeo` + 私有仓/KOTS `.airgap`） | N/A | **借鉴**：Kubernetes 形态一等公民交付与验签标准 |
| **【D. 桌面端】**<br>**Electron `electron-updater`** | `latest*.yml`（支持 Generic HTTP/S3/自托管私服） | 应用内静默下载 + 重启提示 | **`.blockmap` HTTP Range 差分增量更新**（省 70%-90% 流量）+ `stagingPercentage` 灰度 | 无本地 DB | **macOS Developer ID 公证 + Win Authenticode + SHA-512** | **强（可由企业 FDBase Server 托管内网 Feed）** | 需结合服务端 `/capabilities` 锁版 | **借鉴**：FDBase 桌面端已引入该库，补齐签名、差分与企业 Server 代理即闭环 |

### 2.3 开源生态 10 条血泪反模式（Anti-Patterns — FDBase 严格禁止）

1. **容器内原地覆写二进制**：击穿镜像不可变性，导致非 root `permission denied`（`sub2api` #8467）、容器重建版本回退与 K8s 多副本版本分裂（#8687）。
2. **容器内挂载 `/var/run/docker.sock` 换取“Web 一键升级”**：等同将宿主机 root 权限交给 Web 进程，一次应用层漏洞即可直接逃逸接管整台宿主机。
3. **同步 HTTP 长请求执行下载与升级**：被 Nginx/Cloudflare/ALB 默认 30–60s 超时直接切断，留下半截状态或孤儿锁（`sub2api` #4504）。
4. **硬编码直连 `api.github.com` 且用域名白名单代替密码学验签**：同时触发匿名 60 req/h 限流、中国大陆超时（#6177/#5291），又无法抵御源站投毒且封死内网镜像站。
5. **校验和 Fail-Open**：当 `checksums.txt` 或签名文件缺失时静默放行安装（`sub2api` #7672）。
6. **无磁盘空间预检与跨文件系统 `os.Rename`**：根分区写满拖垮 PostgreSQL WAL（`1Panel` 设 500MB 硬门禁）；临时目录放 `/tmp`（tmpfs）导致向 `/usr/local/bin`（ext4）原子重命名报 `EXDEV`。
7. **无 `boot_id` 识别导致重启“假就绪” & 非托管平台返回“假成功”**：轮询 `/health` 命中排空中的旧进程过早刷新页面；不支持重启的平台返回 `200 OK` 让前端空倒计时（#8233）。
8. **PostgreSQL 迁移后直接回滚程序镜像，或用 `down.sql` 盲目自动降库**：前者引发 Schema 校验冲突与旧 SQL 写坏新表（Gitea/Dify 血泪教训），后者在生产库上极易造成不可逆数据丢失。
9. **对有状态数据库栈使用已归档的 Watchtower + `:latest`**：上游发版引入破坏性迁移或 PG 大版本变更时，凌晨无人值守自动重启直接导致全库不可用。
10. **桌面端先于企业自托管服务端静默升级**：公网 Feed 把桌面端推到超前大版本，而内网服务端受变更窗口限制停留在旧版，引发全员断连（Immich 经典痛点）。

---

## 第 3 章：FDBase 现状深度审计与隐藏隐患（直指源码）

基于对 `~/code/fdbase`（基线 `VERSION = 0.3.0`）的只读全量源码审计，FDBase 拥有极高工程水准的底层资产，但同时存在 **6 个必须在上线更新系统前修补的真实硬伤**。

### 3.1 现有优良底座（可直接复用，拒绝重复造轮子）

| 能力领域 | 源码锚点 | 已有成熟能力 |
| :--- | :--- | :--- |
| **单一版本真源与同步门禁** | [VERSION](../VERSION)、[sync-deploy-manifests.sh](../scripts/sync-deploy-manifests.sh#L70-L125) | 根目录 `VERSION` 通过 9 条规则同步 7 个部署清单，并接入 CI/Release 门禁 |
| **健康与迁移探针分离** | [router.go](../server/internal/server/router.go#L181-L182)、[ops.go](../server/internal/platform/drivers/ops.go) | `/api/v1/healthz`（存活）与 `/api/v1/readyz`（含 `migrating` 状态）天然区分 |
| **备份管理器与验证 API** | [backup.go](../server/internal/core/ops/backup.go#L152-L370)、[routes.go](../server/internal/api/ops/routes.go#L497-L639) | 流式 SHA-256 校验、保留策略、`VerifyBackup`、`DryRunRestore`，严格排除 `.master.key` |
| **HA 控制总线与节点清单** | [bus.go](../server/internal/platform/ha/bus.go#L19-L62)、[peers.go](../server/internal/platform/ha/peers.go#L29-L35) | PG17 `LISTEN/NOTIFY` `fdbase_ctrl` 总线与 `/api/v1/system/cluster` 集群视图 |
| **10 大官方消息通道与 Webhook** | [service.go](../server/internal/modules/channels/service.go#L830-L920)、[webhooks.go](../server/internal/platform/webhooks/webhooks.go) | 3 内置通道（飞书/企微/Email）+ 7 官方 Tier-C 插件（钉钉/Discord/Slack/Teams/Telegram/WeChat Clawbot/WhatsApp Cloud）支持 `AbstractCardIR` 卡片；Webhook 已含 Vault 加密、HMAC 签名与 SSRF 防护 |
| **轻量 Web OS 与 Tone UI v1.3** | [App.tsx](../web/src/App.tsx#L94-L141)、[SettingsView.tsx](../web/src/components/SettingsView.tsx#L44-L81) | 主入口 gzip 实测仅 **~93.3 KB / 200 KB**（95,527 B，余量 ~106 KB），全量 `React.lazy`，现成 `ToneBanner`/`ToneSheet`/`ToneCopyButton`/`ToneBadge` 原语 |
| **桌面端基础与白标配置** | [fdbase/desktop `main.ts`](https://github.com/fdbase/desktop/blob/main/desktop/src/main.ts)、[brand.go](../server/internal/core/brand/brand.go#L64-L69)、[fdbase/desktop `edge-supervisor.ts`](https://github.com/fdbase/desktop/blob/main/desktop/src/edge-supervisor.ts) | 已引入 `electron-updater` 且实现安全停机 `installDownloadedUpdate()`（先关 `fdbase-edge` 再安装）；`brand.json` 已预留 `desktop.otaFeedUrl`；启动强校验 `sidecar_version === appVersion` |

### 3.2 必须优先修补的 6 个真实硬伤与缺口

| # | 严重度 | 精准源码位置 | 真实缺陷详情 | 对更新系统的直接破坏 |
| :-: | :-: | :--- | :--- | :--- |
| **1** | **P0** | [release.yml](../.github/workflows/release.yml#L229)<br>[deploy/oem/README.md](../deploy/oem/README.md#L34) | `fdbase-channel-plugin` 读取的是 `main.Version`（现独立维护于 [fdbase/plugins `cmd/fdbase-channel-plugin/main.go`](https://github.com/fdbase/plugins/blob/main/cmd/fdbase-channel-plugin/main.go)），历史 `release.yml` 曾误复用 `GO_LDFLAGS` 注入 `config.Version` | Release Tarball 内的官方插件二进制版本号永远错误，导致版本巡检与一致性核验失真 |
| **2** | **P0** | [sync-deploy-manifests.sh](../scripts/sync-deploy-manifests.sh#L70-L125) | 历史曾漏同步 3 个关键版本文件（`desktop/package.json`、`edge/Cargo.toml` 现独立于 [fdbase/desktop](https://github.com/fdbase/desktop)，[web/package.json](../web/package.json#L3) 留主仓），另 [config.go](../server/internal/config/config.go#L12) 保留默认 `0.3.0-dev` | 一旦 Desktop 与 Rust `edge` 版本不同步，`edge-supervisor.ts:170` 会直接阻断启动 |
| **3** | **P0** | [main.go](../server/cmd/fdbased/main.go#L775-L955)<br>[projects/migrate.go](../server/internal/modules/projects/migrate.go#L71-L89)<br>[workflows/migrate.go](../server/internal/modules/workflows/migrate.go#L72-L90) | ① 8 个内置模块中有 **4 个（`gitkb`、`meetings`、`projects`、`workflows`）迁移缺少 `pg_advisory_xact_lock`**；② **全部 8 个模块迁移均走 `dbMgr.Pooled()` 而非 `Direct()`**；③ `opsProbe.SetMigrating`（`main.go:153-155`）仅包裹 `initStore()`，未覆盖 auth/jobs 与 8 模块迁移 | HA 多节点滚动升级时并发执行 DDL 存在竞态失败风险；接入 Pigsty PgBouncer (`:6432`) 后无法执行 `CONCURRENTLY` 或会话级迁移锁 |
| **4** | **P0** | [Dockerfile](../Dockerfile#L66-L71)<br>[Dockerfile](../Dockerfile#L124-L134)<br>[backup.go](../server/internal/core/ops/backup.go#L252-L261) | `runtime-slim` 与 `runtime-full` 镜像**均未安装 `postgresql-client`（`pg_dump`）**。`BackupManager` 找不到 `pg_dump` 时静默退化为仅存表结构与行数的 `logical_snapshot`（**无真实业务行数据**） | 容器内触发“升级前一键备份”产出的快照根本无法恢复数据，制造极其危险的虚假安全感 |
| **5** | **P1** | [fdbase/desktop `main.ts`](https://github.com/fdbase/desktop/blob/main/desktop/src/main.ts)<br>[router.go](../server/internal/server/router.go#L370-L407)<br>[fdbase/desktop `launcher.js`](https://github.com/fdbase/desktop/blob/main/desktop/src/launcher/launcher.js) | `launcher.js` 已写好完整 `versionSkew`（`upgrade_required`/`upgrade_recommended`）阻断 UI，但 `main.ts:915` 的 `probeServer()` 仅请求 `/api/v1/health`，**从未请求 `/api/v1/capabilities`**；同时服务端 `router.go:380` 硬编码 `MinDesktopVersion = "0.2.0"`；`electron-updater` 未绑定检查/下载事件与 IPC | 客户端-服务端版本强兼容门禁与桌面端自动更新全链路目前处于“空转断链”状态 |
| **6** | **P1** | [fdbase/desktop `release.yml`](https://github.com/fdbase/desktop/blob/main/.github/workflows/release.yml)<br>[webhooks.go](../server/internal/platform/webhooks/webhooks.go#L515)<br>[fdbase/site `wrangler.jsonc`](https://github.com/fdbase/site/blob/main/wrangler.jsonc) | ① 桌面发版流水线缺少 Rust `edge/` 构建步骤且写死 `--publish never`，未产出 OTA Feed；② `platform/webhooks` 的 `DeliverToEndpoint` 尚未挂接 `EventBus` 自动派发；③ 官网 `wrangler.jsonc` 开启 `not_found_handling: "single-page-application"`，请求不存在的 JSON 路径会返回 `200 OK` HTML | 桌面端无法通过 CI 自动化发布带 Sidecar 的 OTA 包；更新事件无法自动推送外部 Webhook；静态清单若直接耦合官网易踩 200 HTML 解析陷阱 |

### 3.3 FDBase 不可触碰的安全与架构铁律（决定最终形态边界）

FDBase 的 [AGENTS.md](../AGENTS.md) 与 [arch_boundary_test.go](../server/internal/arch_boundary_test.go#L92-L223) 定义了 6 条硬红线，直接约束更新子系统的物理边界与代码落包：

1. **Dual-UID（`10001`/`10002`）与 `ProtectSystem=strict`**：[fdbased.service](../deploy/systemd/fdbased.service#L9-L34) 仅赋予 `/var/lib/fdbase` 写权限，`/usr/local/bin` 与 `/usr/share/fdbase/web` 全部只读 → **`fdbased` 绝不自覆写二进制**，OEM/systemd 如需 Web 触发升级必须走特权分离的极简 Socket 守护进程。同时注意 [Dockerfile](../Dockerfile#L90) 中 `/data/runtime` 属组为 `fdbase-agent`（GID `10002`），而 `/data/cache` 与 `/data/backups` 为 `0750 fdbased:fdbased`——**所有更新事件流、暂存包与签名状态必须落盘在 `0750 fdbased:fdbased` 目录（如 `cache/updates`）并在 [config.go](../server/internal/config/config.go#L23-L43) `StandardDataDirs` 注册，且遵守 `AGENTS.md §2.2 & §3.3` 将新增环境变量与目录同步至全部 6 处部署真源，绝不向 `fdbase-agent (10002)` 暴露更新状态**。
2. **零 `docker.sock` 与彻底解耦 Docker**：[docker-compose.prod.yml](../deploy/compose/docker-compose.prod.yml#L24-L27) 强制 `no-new-privileges:true` + `cap_drop: [ALL]` → Docker 形态绝不挂 `docker.sock`，控制面纯 Go 静态实现四态同源，容器更新交由宿主机 `fdbase-upgrade` 或 1Panel/CasaOS 编排。
3. **桌面端严禁内嵌 PG & 手动发版红线**：[fdbase/desktop `release.yml`](https://github.com/fdbase/desktop/blob/main/.github/workflows/release.yml) 必须保持受控触发，桌面端仅管理 Electron 壳与 Rust `fdbase-edge`。
4. **零凭据落盘 / 零触碰 `.master.key`**：升级与备份全链路严格排除 `/var/lib/fdbase/.master.key`（`0600`）与 `.env` 凭据。
5. **8 条 Go AST 单向依赖红线（精确落包映射）**：
   - `server/internal/platform/updater/`：纯无状态算法层——Ed25519 签名信封验签、SemVer 解析、DAG 升级路径求解、复用 `platform/netsec` 安全拉取（零业务/DB/HTTP 路由依赖，满足 Rule 2）。
   - `server/internal/core/ops/`：有状态编排层——定时巡检选主、本地盐灰度分桶、策略存储、预检与 `BackupManager` 联动（满足 Rule 3）。
   - `server/internal/api/ops/`：Huma HTTP 接口层（`/api/v1/system/update*`），零 `pgx` 导入（满足 Rule 8），改动后执行 `make openapi` 同步 `docs/openapi.json`。
   - `server/cmd/fdbased/`：组合根层——连接 `schedulers.go`、PG `ha.ControlBus` 广播、`channels.Service` 卡片通知与 `EventBus → platform/webhooks` 自动扇出。
   - `server/cmd/fdbase/`：纯 HTTP CLI（`fdbase update check|plan|import`、`fdbase backup`），严格禁止导入 `pgx`/`internal/storage`（满足 Rule 6）。
6. **Web 主包 ≤ 200 KB gzip 与 Tone UI v1.3 自动化门禁**（[tone-ui-compliance.test.ts](../web/src/__tests__/tone-ui-compliance.test.ts#L31-L210)）：新增更新页与 Changelog `ToneSheet` 必须 `React.lazy` 懒加载（主包增量控制在 ~0.5 KB）、禁用 `@radix-ui/*` / `transition-all` / `< 12px` 字号、确保 `zh-CN` 与 `en` i18n 100% 对等。

---

## 第 4 章：FDBase 百倍优化最佳解决方案（终极工程蓝图）

核心思想：**控制面感知、验签、预检与推送（Awareness & Push）全形态统一内建于 `fdbased`；宿主机/编排器原子升级与安全回滚（Execution & Rollback）按五态物理隔离执行。**

### 4.1 统一静态发布控制面（Zero-Server + 多源容灾）

放弃动态更新 API（存在单点故障与隐私疑虑），也放弃直连 `api.github.com`（60 req/h 限流与国内断连），采用**四级静态签名清单分发链**：

1. **Tier 1 主源（全球边缘）**：`https://fdbase.com/releases/manifest.json`（及 `.sig`、`atom.xml`）。
   - **规避 SPA 200 HTML 坑**：在 Cloudflare 为 `fdbase.com/releases/*` 挂载**独立轻量 Worker + Cloudflare R2 Bucket**（独立仓 [`fdbase/site`](https://github.com/fdbase/site) 的 `releases-worker/`），与官网 Vite SPA 彻底解耦（发版不触发官网重建，不存在的路径严格返回 `404 JSON` 而非 SPA `index.html`）；客户端仍强制校验 `Content-Type: application/json` + JSON Schema + Ed25519 签名双重保险。缓存头设为 `Cache-Control: public, max-age=300, stale-while-revalidate=86400`，配合 `If-None-Match`（ETag）实现 99% 轮询返回 `304 Not Modified`。
2. **Tier 2 中国大陆镜像**：`https://cn-releases.fdbase.com/releases/manifest.json`（承载与主源字节级完全一致的清单、签名信封与 Tarball/桌面安装包，托管于国内合规对象存储 + 边缘 CDN）。**镜像只提供带宽，不提供信任——篡改 1 bit 即被本地 Ed25519 公钥拒绝。**
3. **Tier 3 开源兜底源**：GitHub Releases 固定 Tag 下载直链（`https://github.com/fdbase/fdbase/releases/download/release-manifest/manifest.json`），绕开 `api.github.com` 速率限制。
4. **Tier 4 企业内网私源**：通过环境变量 `FDBASE_UPDATE_MANIFEST_URL` 指向内网 Nginx/MinIO 镜像站（由 `fdbase mirror sync` 自动同步）。

#### 生产级 `release-manifest.json`（`schema_version: 1`）

```json
{
  "schema_version": 1,
  "seq": 42,
  "generated_at": "2026-06-15T08:00:00Z",
  "expires_at": "2026-07-15T08:00:00Z",
  "signing_key_id": "fdbase-rel-2026-q1",
  "revoked_key_ids": [],
  "mirrors": {
    "global": "https://fdbase.com/releases",
    "cn": "https://cn-releases.fdbase.com/releases",
    "github": "https://github.com/fdbase/fdbase/releases/download"
  },
  "channels": {
    "stable": {
      "latest": "0.5.0",
      "recommended": "0.5.0",
      "rollout": {
        "target_version": "0.5.0",
        "fallback_version": "0.4.2",
        "percentage": 25,
        "bucket_salt": "rel-0.5.0-wave1",
        "promote_after": "2026-06-18T08:00:00Z"
      }
    },
    "beta": { "latest": "0.6.0-rc.1", "recommended": "0.6.0-rc.1" },
    "lts": { "latest": "0.4.2", "recommended": "0.4.2", "eol_at": "2027-06-01T00:00:00Z" }
  },
  "releases": {
    "0.5.0": {
      "version": "0.5.0",
      "channel": "stable",
      "released_at": "2026-06-15T07:45:00Z",
      "yanked": false,
      "yank_reason": "",
      "superseded_by": "",
      "upgrade_graph": {
        "min_upgrade_from": "0.3.0",
        "mandatory_hops": [
          {
            "when_below": "0.4.0",
            "must_install": "0.4.2",
            "reason_zh": "0.4.2 包含历史数据回填迁移，从低于 0.4.0 升级前必经 0.4.2。",
            "reason_en": "0.4.2 runs required backfill migrations before upgrading to 0.5.0."
          }
        ]
      },
      "database": {
        "min_pg_major": 17,
        "required_extensions": ["vector"],
        "migration_risk": "backup_recommended",
        "rollback_safe_to": "0.4.2",
        "schema_contract": {
          "core_head": "0018_update_audit_log.sql",
          "module_heads": {
            "devstudio": "0003_mod_dev_studio_portal.sql",
            "meetings": "0002_mod_meetings_v2.sql"
          },
          "backward_compatible_until": "0.4.0",
          "destructive_ddl": false
        }
      },
      "desktop_compat": {
        "min_desktop_version": "0.4.0",
        "recommended_desktop_version": "0.5.0",
        "hard_block_below": "0.3.0"
      },
      "security_advisories": [
        {
          "id": "GHSA-xxxx-yyyy-zzzz",
          "cve": "CVE-2026-12345",
          "cvss": 8.8,
          "severity": "high",
          "urgency": "immediate",
          "affected_range": "<0.5.0",
          "summary_zh": "修复插件 Webhook 签名比对时序侧信道风险。",
          "summary_en": "Fixes timing side-channel in plugin webhook verification.",
          "url": "https://github.com/fdbase/fdbase/security/advisories/GHSA-xxxx-yyyy-zzzz"
        }
      ],
      "release_notes": {
        "url": "https://github.com/fdbase/fdbase/releases/tag/v0.5.0",
        "highlights_zh": ["新增系统与版本更新中心与离线 .fdbpkg 导入"],
        "highlights_en": ["Introduced System & Version Hub with air-gapped .fdbpkg import"]
      },
      "artifacts": {
        "docker": {
          "full": { "ref": "ghcr.io/fdbase/fdbase:0.5.0", "digest": "sha256:9f86d081...", "platforms": ["linux/amd64", "linux/arm64"] },
          "slim": { "ref": "ghcr.io/fdbase/fdbase:0.5.0-slim", "digest": "sha256:4b227777...", "platforms": ["linux/amd64", "linux/arm64"] }
        },
        "helm": { "chart_ref": "oci://ghcr.io/fdbase/charts/fdbase", "version": "0.5.0", "digest": "sha256:e3b0c442..." },
        "linux_tarball": {
          "amd64": { "filename": "fdbase_0.5.0_linux_amd64.tar.gz", "size": 42891024, "sha256": "a1b2c3d4..." },
          "arm64": { "filename": "fdbase_0.5.0_linux_arm64.tar.gz", "size": 40123456, "sha256": "f6e5d4c3..." }
        },
        "offline_bundle": {
          "amd64": { "filename": "fdbase_0.5.0_offline_linux_amd64.fdbpkg", "size": 318000128, "sha256": "11223344..." }
        }
      }
    }
  },
  "desktop": {
    "stable": {
      "version": "0.5.0",
      "staging_percentage": 100,
      "feed_urls": {
        "global": "https://fdbase.com/releases/desktop/stable/",
        "cn": "https://cn-releases.fdbase.com/releases/desktop/stable/"
      },
      "min_server_version": "0.3.0"
    }
  }
}
```

#### 三大控制面核心算法
- **零遥测确定性灰度**：每个实例首次启动在本地生成永不出站的 16 字节 `local_rollout_salt`，本地计算 `bucket = BigEndianUint32(SHA256(local_rollout_salt + ":" + rollout.bucket_salt)[:4]) % 100`。`bucket < rollout.percentage` 才展示 `target_version`，否则展示 `fallback_version`——**实现 10% → 25% → 100% 渐进放量且 0 字节数据出站**。
- **30 秒 Kill-Switch（`yanked: true`）**：`make yank` 无需重编产物，仅将故障版本标 `yanked: true`、回退 `channels.stable.latest`、`seq+1` 重新签名并 Purge CDN。未升级实例立即止损，已升级实例触发 L2 高危撤回横幅与 Prometheus `fdbase_current_version_yanked == 1`。
- **多跳升级 DAG 求解**：依据 `min_upgrade_from` 与 `mandatory_hops`，自动将 `0.3.0 → 0.5.0` 拆解为 `0.3.0 → 0.4.2 → 0.5.0` 顺序计划，禁止越跳升级破坏数据回填。

---

### 4.2 双轨零信任供应链安全（云端强溯源 + 离线纯 Go 验签）

单一机制无法同时覆盖 K8s 云原生合规审计与涉密气隙内网，因此借鉴 `Tailscale distsign` 与 `Sigstore/Cosign` 构建**双轨 Fail-Closed 验签体系**：

| 轨道 | 目标对象与场景 | 密码学机制 | 核心防线 |
| :--- | :--- | :--- | :--- |
| **轨道 A：云原生强溯源** | GHCR 多架构镜像、OCI Helm Chart、CI Tarballs（在线 / K8s Kyverno / Flux / ArgoCD） | GitHub Actions OIDC (`id-token: write`) + **Sigstore Cosign Keyless**（Fulcio 短期证书 + Rekor 透明日志）+ **SLSA Build Level 3 Provenance** + **SPDX SBOM** | 零长期私钥；K8s 准入策略可精确绑定工作流路径 `release.yml@refs/tags/v*`，阻断非官方构建镜像入集群 |
| **轨道 B：离线轻量 TUF-Lite** | `manifest.json.sig`、`SHA256SUMS.sig`、`.fdbpkg` 离线包（全部形态 + 气隙内网 + 宿主机脚本） | Go 1.26 标准库 **`crypto/ed25519`**（零 CGO，二进制增量 < 15KB）+ **两级分层密钥**（编译期内置 2 把离线硬件 Root 公钥 → 签发短期 CI Release 公钥证书 `key_cert`） | ① **密钥无感轮换**：年换 CI Key 无需老客户先升级二进制；<br>② **防回滚攻击**：本地持久化 `last_seen_seq`，严格拒绝 `seq < last_seen_seq`；<br>③ **防冻结攻击**：在线模式强制校验 `expires_at`（CI 每周 Cron 自动续期 30 天）；<br>④ **应急吊销**：`revoked_key_ids` 即时废除泄露密钥；<br>⑤ **100% Fail-Closed**：缺签名或验签失败一律拒绝执行 |

---

### 4.3 五大交付形态 + 气隙离线：差异化最佳升级与回滚架构

#### 五态运行机制与安全边界全景表

| 交付形态 | 运行时识别信号 | 管理后台操作能力 | 原子升级与安全回滚核心机制 | 严守的 FDBase 红线 |
| :--- | :--- | :--- | :--- | :--- |
| **1. Docker Compose & 1Panel / CasaOS** | `/.dockerenv` 或 `FDBASE_DEPLOY_MODE=docker\|1panel\|casaos` | **禁容器内自替换**；展示诊断、迁移风险、**按 `full`/`slim` 变体精准生成升级命令**；支持一键触发 `pg_dump` 备份与外部 Webhook | • **宿主机 `fdbase-upgrade` CLI**（零依赖 bash/Go 版）：验签 → 强制真实 `pg_dump` → 按 `@sha256:...` 拉镜像 → 原子改写 `.env.prod` → 重建容器 → `/api/v1/readyz` + 版本号 120s 看门狗 → **失败自动恢复旧 `.env.prod` 回滚**；HA Profile 先执行 `--migrate-only` 再逐台滚动 `fdbase-a` → `fdbase-b`<br>• **1Panel / CasaOS**：CI 稳定版发版自动提商店 PR，走面板原生一键升级 | 绝不挂载 `docker.sock`；保持 `USER 10001`、`cap_drop: [ALL]`；禁生产 `:latest` 与 Watchtower |
| **2. Linux `systemd`（+ Pigsty PG17）** | 非容器 + systemd 检测或 `FDBASE_DEPLOY_MODE=systemd` | 默认提供一键备份 + CLI 升级指令；启用可选 `fdbase-updater.socket` 后可开放 **Web 一键升级 + SSE 进度** | • **A/B 不可变目录布局**：`/opt/fdbase/releases/<ver>/` 完整封装 4 个二进制 + `web/dist`；通过单次内核 `rename(2)` 原子切换 `/opt/fdbase/current` 软链（保留 `previous` 与最近 3 槽）<br>• 升级前 500MB 磁盘预检 + 真 `pg_dump` + 降权执行 `--migrate-only`<br>• 看门狗校验 `/api/v1/readyz` + `X-FDBase-Boot-Id`，失败 3 秒自动切回 `previous`<br>• 提供宿主逃生舱 **`fdbase-ctl restore`**（借鉴 `1pctl restore`） | `fdbased.service` 100% 保持 `ProtectSystem=strict` 与 UID `10001`；不覆盖 `.master.key` 与 `/etc/fdbase/fdbase.env` |
| **3. Kubernetes Helm** | `KUBERNETES_SERVICE_HOST` 或 `FDBASE_DEPLOY_MODE=helm` | **严格只读状态与风险提示**；输出 `helm upgrade` 命令与 `values` diff 摘要 | • 推送带 Cosign 签名的 OCI Chart（`oci://ghcr.io/fdbase/charts/fdbase`）<br>• 新增 **Pre-Upgrade Job Hooks**：`weight -10` 触发 `pg_dump` 备份，`weight -5` 以 UID `10001` 跑 `fdbased --migrate-only`（失败直接中止发布，线上 Pod 零受损）<br>• HA `RollingUpdate`（`maxUnavailable: 0, maxSurge: 1`）+ `PDB` + `preStop` 5s 排空 + `helm upgrade --atomic`<br>• 提供官方 **Renovate Preset** 对接 ArgoCD / Flux GitOps | `runAsNonRoot: true`、`automountServiceAccountToken: false`、绝不在 Pod 内写文件 |
| **4. OEM 硬件一体机（Cloud-init）** | 新增 `/etc/fdbase/appliance.json`（或兼容现存 `/etc/fdbase/oem-brand.json` / `/var/lib/fdbase/.first-boot-done`）或 `FDBASE_DEPLOY_MODE=oem` | **原生 Web UI 1-Click 升级 + 离线 `.fdbpkg` 上传 + 实时 SSE 进度条** | • 复用 `/opt/fdbase` 原子软链 + **Socket 激活极小特权守护进程 `fdbase-updater`**（平时零进程零内存；`SO_PEERCRED` 校验 Peer UID == `10001`；独立 Ed25519 验签，零信任 `fdbased` 输入；升级后同步刷新 `/etc/avahi/services/fdbase.service` TXT 版本号并 reload Avahi）<br>• 进阶硬件固件演进：OS 根分区可采用 ZimaOS/Umbrel 式 **RAUC A/B 双只读槽位**，PG17 与 `/var/lib/fdbase` 严格落盘独立持久数据分区 | 严禁覆盖 `.master.key`、`.first-boot-done`、`brand.json`；攻陷 `fdbased` 仍无法向 `fdbase-updater` 注入未签名代码或任意命令 |
| **5. Electron 桌面端 + Rust `fdbase-edge`** | Electron Runtime | 应用内静默差分下载 + 重启安装；受服务端兼容策略与企业锁版约束 | • `electron-updater` + HTTP Range **`.blockmap` 差分更新**（流量省 70%-90%）<br>• **企业内网 Server 代理 Feed**：服务端在 `/api/v1/desktop/releases/` 托管离线包内的桌面端产物，通过 `/api/v1/capabilities`（及 `brand.desktop.otaFeedUrl`）自动下发并支持管理员锁死组织桌面版本<br>• **三态兼容门禁**：修复 `main.ts:915` 调 `/api/v1/capabilities` 激活 `launcher.js` 已有门禁（`< hard_block_below` 硬阻断、`>= hard_block_below && < min_desktop_version` 软提示、`> server_version` 按功能开关降级）<br>• **macOS/Win 签名与防锁死**：macOS 公证 + Inside-Out 独立签 `fdbase-edge` 保住 CoreAudio TCC 权限；Win 用 Azure Trusted Signing；安装前等待活跃录制结束并由 `installDownloadedUpdate()` 先彻底关闭 `fdbase-edge` 防 Windows `EBUSY` | 严禁内嵌 PG；`desktop-release.yml` 严格维持 `workflow_dispatch` 手动触发；保持 `sidecar_version === appVersion` |
| **6. 政企气隙内网（跨形态）** | `FDBASE_OFFLINE_MODE=true` | 0 外网请求；提供 **`.fdbpkg` 离线包上传与校验向导** | • 统一 `.fdbpkg`（`tar.zst`）自包含签名清单 + 二进制/OCI 镜像/Helm/桌面包；Web UI 流式写盘防 OOM + CLI `fdbase update import`；纯离线 Ed25519 验签 + `seq` 防降级；提供 `fdbase mirror sync` 生成内网多实例统一镜像站 | 进程全生命周期 **0 次 DNS 解析、0 次公网 Socket 建连** |

#### 关键升级与自动回滚时序图（Docker 宿主机编排）

```mermaid
sequenceDiagram
    autonumber
    actor Ops as 运维管理员 (Host)
    participant UP as fdbase-upgrade (宿主机 CLI)
    participant CP as Release Control Plane
    participant PG as PostgreSQL 17 (Direct DSN)
    participant DC as Docker Engine / Compose
    participant APP as fdbase 容器 (UID 10001)

    Ops->>UP: fdbase-upgrade --to 0.5.0 --env-file .env.prod
    UP->>CP: GET manifest.json + manifest.json.sig
    UP->>UP: Ed25519 验签 + seq 防回滚 + 检查 yanked 与多跳 DAG
    UP->>UP: Pre-flight 预检 (磁盘余量 / 备份 .env.prod / 校验 full 或 slim 变体)
    UP->>PG: 触发真实 pg_dump (强校验 mode==pg_dump 与 SHA256)
    PG-->>UP: 返回已验证快照 pre-upgrade-v0.5.0.tar.gz
    UP->>DC: docker pull ghcr.io/fdbase/fdbase@sha256:...
    UP->>UP: 原子更新 .env.prod 版本与 Digest
    UP->>DC: docker compose up -d --no-deps fdbase (HA 模式逐台滚动)
    loop Watchdog 观察窗 (120s, 每 2s)
        UP->>APP: GET /api/v1/readyz 与 /api/v1/system/info
        APP-->>UP: 200 OK (migrating=false, version=0.5.0, boot_id 已更新)
    end
    alt 看门狗超时或容器 CrashLoop
        UP->>UP: 还原 .env.prod.bak (旧版本)
        UP->>DC: docker compose up -d --no-deps fdbase (自动回滚旧镜像)
        UP->>APP: 验证旧版 /api/v1/readyz 恢复 200 OK
        UP-->>Ops: 返回非 0 退出码 + 完整故障与日志摘要
    else 升级成功
        UP-->>Ops: 升级完成 (保留旧镜像 1 版供快速人工回退)
    end
```

#### 关键升级与自动回滚时序图（Linux systemd / OEM 特权分离 Socket Updater）

```mermaid
sequenceDiagram
    autonumber
    actor Admin as 管理员 (Web OS)
    participant UI as React 19 版本中心
    participant FDB as fdbased (UID 10001 / ProtectSystem=strict)
    participant SOCK as systemd Socket (/run/fdbase-updater/updater.sock)
    participant UPD as fdbase-updater (Root / Socket-Activated)
    participant PG as PostgreSQL 17

    Admin->>UI: 点击 "备份并升级至 0.5.0" (二次确认)
    UI->>FDB: POST /api/v1/system/upgrade (返回 202 Accepted + job_id)
    FDB->>SOCK: Unix Socket RPC ApplyUpgrade(version, hmac_token)
    Note over SOCK,UPD: 平时零进程零内存，连接到达瞬间由 systemd 拉起
    SOCK->>UPD: 移交监听 FD
    UPD->>UPD: 1. SO_PEERCRED 强校验 Peer UID==10001 / 2. 独立 Ed25519 验签 (零信任 fdbased)
    UPD-->>FDB: 写入 /var/lib/fdbase/cache/updates/upgrade-events.jsonl (10001:10001 0640)
    FDB-->>UI: 建立 SSE /api/v1/system/upgrade/{job_id}/events 实时推送进度
    UPD->>PG: Phase 1 以 setuid/setgid(10001) 降权或经 fdbased 触发真实 pg_dump 与 SHA256 校验
    UPD->>UPD: Phase 2 下载验签并解压至 /opt/fdbase/releases/0.5.0
    UPD->>PG: Phase 3 以 setuid(10001) 降权执行 releases/0.5.0/fdbased --migrate-only
    UPD->>UPD: Phase 4 rename(2) 原子切换 current -> 0.5.0 并刷新 Avahi TXT 版本
    UPD->>UPD: Phase 5 systemctl restart fdbased.service
    Note over UI,FDB: fdbased 重启 2-4 秒，前端凭 Last-Event-ID 与 X-FDBase-Boot-Id 自动续播 SSE
    loop Phase 6 健康观察窗 (60s)
        UPD->>FDB: 轮询 127.0.0.1:8080/api/v1/readyz (验证 200 且 version==0.5.0)
    end
    alt 健康检查通过
        UPD->>UPD: 写入 COMPLETED 事件，清理 staging，空闲 30s 自动退出
        FDB-->>UI: 推送完成并刷新新版 Web OS 资产
    else 新版启动崩溃或超时
        UPD->>UPD: 原子回滚 rename(2) current -> previous 并重启 fdbased
        UPD->>FDB: 验证旧版 /api/v1/readyz 200 OK 并写入 ROLLED_BACK 诊断摘要
        FDB-->>UI: SSE 续播自动回滚报告
    end
```

> **安全边界证明**：在 `fdbased.service` 中仅需在 `ReadWritePaths` 追加 `/run/fdbase-updater`（供 `connect(2)` 连接 `SocketGroup=fdbased, SocketMode=0660`），`ProtectSystem=strict` 与 `NoNewPrivileges=true` 100% 完整；`fdbase-updater.service` 仅对 `/opt/fdbase`、`/var/lib/fdbase/cache/updates`（`0750 fdbased:fdbased`，与 `fdbase-agent` GID `10002` 完全隔离）、`/var/lib/fdbase/backups` 与 `/etc/avahi/services` 拥有写权限，且在 Phase 1 备份与 Phase 3 迁移时强制 `setuid(10001)/setgid(10001)` 降权（或委托 `fdbased` 的 `BackupManager`），防止 `root:root` 属主破坏 `BackupManager` 后续读写，并对 `upgrade-events.jsonl` 显式设属主 `10001:10001 (0640)`。即便 `fdbased` 被完全攻陷，攻击者也只能请求 `fdbase-updater` 升级至经内置 Root 公钥验签的官方版本或合法 `.fdbpkg`，无法传入任意 URL、无法执行任意 Shell、无法绕过签名校验。

---

### 4.4 PG17（65 表）安全迁移与可回滚纪律

针对实测扫描的 **65 张业务与基础设施表**（34 张核心表含 2 张默认分区 + 29 张 8 大模块表 + 2 张动态表 `oidc_providers`/`fdbase_jobs`，外加 2 张迁移元数据表），确立五条硬工程纪律：

1. **优先修复 4 项现有迁移与备份硬伤**：
   - 将全部 8 个内置模块迁移从 `dbMgr.Pooled()` 统一切换至 `dbMgr.Direct()`，为 `gitkb`/`meetings`/`projects`/`workflows` 补齐锁保护；
   - 在编排顶层引入会话级全局互斥锁 `pg_try_advisory_lock(hashtext('fdbase_global_migrate_v1'))`，将 `opsProbe.SetMigrating(true/false)` 覆盖从 `initStore()` 扩展至 auth/jobs 与全部 8 模块迁移结束；
   - 所有事务 DDL 强制注入 `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5min';`，并支持 `-- fdbase:no-tx` 文件头指令以在非事务直连上安全执行 `CREATE INDEX CONCURRENTLY`（同时核查 `pg_index.indisvalid`）；
   - 修复容器内 `pg_dump` 缺失（**注意 Debian 12 Bookworm 陷阱**：`runtime-slim` 基于 `debian:bookworm-slim`、`runtime-full` 基于 `node:22-bookworm-slim`，默认 apt 源仅提供 `postgresql-client-15`，直连 PG17 会报 `server version mismatch` 中止！因此若在 `Dockerfile` 内置 PG17 `pg_dump`/`pg_restore`，必须通过 **PGDG 官方源 `apt.postgresql.org`** 安装 `postgresql-client-17`，或采用多阶段构建 `COPY --from=postgres:17-bookworm`，亦可在宿主机/K8s Job 侧调用外部 PG17 客户端），并在 `BackupOptions` 增加 **`RequireFullDump: true`** 硬门禁——升级流程绝不允许 `logical_snapshot` 冒充全量备份；支持 Pigsty/CloudNativePG 托管集群通过 `FDBASE_EXTERNAL_DB_BACKUP=true` 声明外部 PITR 接管。
2. **Expand-and-Contract 双向兼容铁律 + CI 静态 SQL Lint**：
   - 任何相邻版本 `N-1` 与 `N` 在滚动升级与紧急回滚期间必须能共享同一份 PG17 Schema 无损运行：
     - **Expand（版本 `N`）**：仅允许新建表、加可空/带常量默认列、`CREATE INDEX CONCURRENTLY`、`ADD CONSTRAINT ... NOT VALID`。
     - **Migrate（`N ~ N.x`）**：新代码双写、后台 `FOR UPDATE SKIP LOCKED` 批次回填、`VALIDATE CONSTRAINT`。
     - **Contract（至少跨 1 个 Minor 至 `N+1`）**：确认全量升级后再清理旧列/旧表，同时在 Manifest 写入 `min_upgrade_from`。
   - 在 `server/internal/storage/migrate_lint_test.go`（纳入 `make check`）静态扫描新增 SQL：未声明 `-- fdbase:risk=breaking` 严禁出现 `DROP TABLE`/`DROP COLUMN`/`ALTER COLUMN ... TYPE`/`TRUNCATE` 或无 `DEFAULT` 的 `ADD COLUMN ... NOT NULL`。
3. **启动期 Schema 版本守卫（借鉴 Gitea / Forgejo，覆盖核心与全部 8 大模块）**：
   - 在 DB 元数据中同时校验核心 `schema_migrations` 与 8 大模块的 `module_schema_migrations`，并记录全局 `min_compatible_server_version`。旧版二进制启动若检测到库内 `min_compatible_server_version > config.Version`（或存在超出当前二进制认知的核心/模块不可逆迁移记录），**直接拒绝启动并输出明确的备份恢复命令**，杜绝带病启动写坏数据。
4. **独立预检与迁移 CLI**：
   - `fdbased --migrate-check`：纯只读预检（检查 PG ≥ 17、`vector` 扩展、Direct DDL 权限、阻塞长事务 `pg_stat_activity > 30s` 与磁盘余量）。
   - `fdbased --migrate-only`：串行跑完迁移即退出（供 Helm Pre-Upgrade Job、Docker HA 与 `fdbase-updater` 统一调用）。
   - `fdbased admin schema-status` / `preflight --target-version X.Y.Z`：宿主机诊断命令。
5. **三级 `migration_risk` 备份与回滚契约**：
   - `safe`：纯代码秒级无损回滚（无需动库）；
   - `backup_recommended`：强制通过真实 `pg_dump` + `VerifyBackup`（或外部 PITR 确认），应用切回旧版仍可兼容；
   - `breaking`：强制全量 `pg_dump` + 管理员二次确认，禁止无人值守自动升级；失败时停服并引导按快照恢复数据库后降级程序。

---

### 4.5 高信噪比智能更新推送、HA 协同与 Web 管理台体验

遵循“**零广告打扰普通成员、绝不错过 Critical CVE、100% 复用现有通道与 Tone UI 原语**”原则：

1. **Admin/Owner-Only 四级分层 UX（Tone UI v1.3，主包增量 ~0.5 KB）**：
   - **L0 静默感知**：存在常规新版时，仅对 `owner`/`admin` 在 [App.tsx](../web/src/App.tsx#L1620-L1628) 侧边栏 `Settings` 导航旁展示克制小圆点（参照 `pendingApprovalsCount` 机制），绝不弹窗；侧边栏底部展示当前版本。
   - **L1 系统与版本中心**（懒加载 Tab 挂载于 [SettingsView.tsx](../web/src/components/SettingsView.tsx#L350-L385) `Workspace & Ops` 分组下）：单页展示当前版本/部署形态/HA 各节点版本一致度、通道切换（`stable`/`beta`/`lts`）、迁移风险徽章、必经跳板提示、升级前一键真备份按钮、按形态生成的 `ToneCopyButton` 升级命令区（或 OEM 一键升级 SSE 控制台 / 离线 `.fdbpkg` 上传区）、以及用 `ToneSheet` 展示的双语 Release Notes 抽屉。
   - **L2 高危安全 / 撤回横幅**：仅当命中 `critical`/`high` + `urgency == immediate` CVE 或当前运行版本 `yanked == true` 时，在 [App.tsx](../web/src/App.tsx#L2193-L2219) 顶部渲染 `ToneBanner`（支持 24h 暂缓，不可被常规规则永久静音）。
   - **L3 外部运维推送与观测**：
     - **复用 `channels.Service`**：新增 `BroadcastSystemNoticeCard`，一次打通全部 10 大官方通道（飞书/企微/Email + 7 个 Tier-C 插件：钉钉/Discord/Slack/Teams/Telegram/WeChat Clawbot/WhatsApp Cloud），以 `extsdk.AbstractCardIR` 下发结构化更新卡片；
     - **打通 `EventBus → platform/webhooks`**：订阅 `system.update.available` / `security_advisory` / `version_yanked` / `completed` / `rolled_back` 自动扇出，自带 HMAC-SHA256 签名与 `X-FDBase-Delivery-ID` 幂等头；
     - **Prometheus `/metrics` 4 项低基数指标**：`fdbase_build_info`、`fdbase_update_available`、`fdbase_current_version_yanked`、`fdbase_update_check_last_success_timestamp_seconds`；
     - **静态 Atom/RSS**：同步发布 `https://fdbase.com/releases/atom.xml` 与 `security-atom.xml`，供纯内网企业安全官外部订阅。
2. **HA 集群协同与防疲劳治理**：
   - HA 集群使用 PG `pg_try_advisory_lock` 选主，确保仅 1 个节点定时（每 6h ± 15min 抖动）拉取外部清单，校验通过后落库 `system_update_state` 并经 `ha.ControlBus` 广播 `system_update_synced`；扩展 `PeerRegistry` 上报各节点 `Version` 与 `DeployMode`，可视化 HA 滚动升级进度。
   - 响应头全局注入 `X-FDBase-Boot-Id`（进程启动随机 UUID），彻底解决重启后前端轮询假就绪问题。
   - 本地持久化 `notified_versions` 去重（同版本同级别仅推 1 次）；支持 Snooze 7/30 天或忽略特定版本（高危 CVE 自动穿透）；默认 **Notify-Only**，仅允许 systemd/OEM 管理员在显式配置维护窗口后开启“安全 Patch 自动应用”（需同时满足 Patch 递增 + `migration_risk == safe` + 无活跃任务 + 备份成功）。
3. **更新控制面零遥测与 `OFFLINE_MODE` 硬熔断**：
   - 更新控制面（`releases-worker`）外呼请求仅携带固定 `User-Agent: FDBase-Updater/1` 与 `If-None-Match`，绝不携带实例 UUID、域名、当前版本号或任何统计字段。
   - 独立的崩溃报告、帮助反馈与匿名产品遥测通道（`ingest.fdbase.com`）与更新源物理隔离，详见 [ADR-0009](adr/ADR-0009-feedback-crash-reporting-and-transparent-telemetry.md)，同样受 `FDBASE_OFFLINE_MODE=true` 物理硬熔断约束。
   - 当 `FDBASE_OFFLINE_MODE=true`（或 `FDBASE_UPDATE_CHECK_ENABLED=false`）时，构造期直接注入 `NoopFetcher`，全生命周期 **0 次 DNS、0 次公网连接**，纳入单元测试与 `fdbase doctor` 检查项。

---

### 4.6 维护者 1-Command 百倍发版流水线

为 `fdbase/fdbase` 建立“本地 1 命令切版 + CI 全自动构筑/双轨签名/原子发布/冒烟验收 + 30 秒熔断”流水线：

```mermaid
flowchart LR
    subgraph Local["维护者本地 (1 Command)"]
        L1["make release VERSION=0.5.0 CHANNEL=stable"] --> L2["sync-deploy 全量同步 + SQL Lint 推断风险 + git-cliff 双语 Notes"]
        L2 --> L3["make check && make verify-deploy + 签名 Tag v0.5.0"]
    end

    subgraph CI["GitHub Actions (release.yml)"]
        C1["1. Gate: Tag==VERSION + verify-deploy + SQL Lint"]
        C2A["2a. Docker 多架构 (full/slim) -> GHCR + Cosign + SLSA L3 + SBOM"]
        C2B["2b. Linux Tarballs (修正 plugin ldflags) + Ed25519 .sig + .fdbpkg"]
        C2C["2c. Helm Package -> GHCR OCI + Cosign + SLSA"]
        C3["3. GitHub Release 归档全部产物与签名"]
        C4["4. 原子发布: 先传大文件至 R2/CN Mirror -> 最后覆写 manifest.json(.sig) + Purge CDN"]
        C5["5. Stable 自动向 1Panel & CasaOS AppStore 提合规 PR"]
        C6["6. Post-Release Smoke: 实测 manifest 验签 + cosign verify + 容器 readyz"]

        C1 --> C2A
        C1 --> C2B
        C1 --> C2C
        C2A --> C3
        C2B --> C3
        C2C --> C3
        C3 --> C4
        C4 --> C5
        C4 --> C6
    end

    subgraph Ops["运维守护 Workflows"]
        O1["make yank -> yank-release.yml (30s 撤回 + seq+1 重签 + Purge)"]
        O2["manifest-heartbeat.yml (每周 Cron 自动续期 expires_at +30d)"]
        O3["desktop-release.yml (保持手动触发: 编译 Rust edge + 公证/签名 + 合并 desktop 节点)"]
    end

    L3 --> C1
```

**原子发布铁律**：`publish-manifest` 必须先将所有 Tarball、`.fdbpkg` 与桌面安装包上传至 R2 与国内镜像并验证 SHA-256 与 HTTP 200，**最后一步才原子覆写 `manifest.json` + `manifest.json.sig` 并 Purge CDN**，彻底消除“清单已曝光但安装包 404”的竞态窗口。

---

## 第 5 章：分阶段落地路线图与 ROI 优先级（P0 / P1 / P2）

按**“先修真实地基硬伤 → 极小投入上线版本探查与推送（最高 ROI）→ 分形态原子升级与安全回滚 → 双轨签名、OEM Updater、气隙与桌面闭环”**拆分为三个高内聚阶段，每阶段均可独立验收上线。

### 5.1 核心架构权衡速查表

| 决策点 | 最终选定方案 | 明确放弃方案 | 核心工程理由 |
| :--- | :--- | :--- | :--- |
| **Docker 升级执行体** | 宿主机 `fdbase-upgrade` CLI（零 `docker.sock`）+ 1Panel/CasaOS 商店 PR | 容器内挂 `docker.sock` 或容器内覆写二进制 | 严守 Dual-UID、`cap_drop: [ALL]` 与不可变镜像基线，彻底规避 `sub2api` #8467/#8687 |
| **systemd / OEM 一键升级** | `/opt/fdbase` 原子 `rename(2)` 软链 + Socket 激活极小 `fdbase-updater` | `fdbased` 自覆写二进制 或 免密 `sudo` | 兼顾一体机 1-Click SSE 体验与 `ProtectSystem=strict`；`SO_PEERCRED` + 独立验签阻断提权 |
| **离线验签引擎** | Go `crypto/ed25519` 分层 Root/Release 密钥 + `seq`/`expires_at` | 仅 SHA-256 / 传统 GPG / 重型 `go-tuf` | 零 CGO、< 15KB、气隙可用、支持年换密钥且完整防回滚防冻结 |
| **PG17 回滚策略** | Expand-and-Contract 双向兼容 + 启动 Schema 守卫 + 真 `pg_dump` 门禁 | 编写 `down.sql` 自动回滚 DDL | 生产库执行 `down.sql` 极易丢数据；Expand-and-Contract 让 95% 升级实现纯代码秒回滚 |
| **静态控制面托管** | `fdbase.com/releases/*` 独立 CF Worker + R2 + CN Mirror | 放进 `site/public/` 耦合官网构建 或 直连 `api.github.com` | 发版不重编官网、规避 SPA 200 HTML 坑、无 60 req/h 限流、国内秒开、30s Kill-Switch |

### 5.2 分阶段实施任务表（P0 / P1 / P2）

| 阶段 | 优先级与 ROI | 核心任务拆解 | 精准涉及文件 / 模块 | 验收标准（Definition of Done） | 预估工作量 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P0：修补地基硬伤与上线版本探查推送** | **最高 ROI**<br>先消雷、立见效 | **P0.1 发版与版本锚点止血**：<br>1. 修复 `fdbase-channel-plugin` `-X main.Version` 注入错误；<br>2. 扩展 `sync-deploy-manifests.sh` 纳管 `desktop/package.json`、`edge/Cargo.toml`、`web/package.json`。<br>**P0.2 PG17 迁移与备份止血**：<br>3. 8 模块迁移全切 `Direct()` + 为 4 缺失模块补锁 + 顶层全局锁 + `lock_timeout` + `opsProbe.SetMigrating` 全覆盖；<br>4. 新增 `--migrate-check` / `--migrate-only` 与启动期 Schema 版本守卫；<br>5. 解决容器 `pg_dump` 缺失，为 `BackupOptions` 强制 `RequireFullDump`。<br>**P0.3 静态控制面与智能推送上线**：<br>6. 落地 `release-manifest.json` v1 + 纯 Go Ed25519 验签/防回滚包 + CF Workers `/releases/*` 独立路由 + `FDBASE_OFFLINE_MODE` 硬熔断；<br>7. 实现 `/api/v1/system/update*`、HA 单主轮询、`X-FDBase-Boot-Id`、`PeerInfo.Version`、`/metrics` 4 项指标；<br>8. 复用 `channels.Service`（10 通道卡片）+ 打通 `EventBus → platform/webhooks`；<br>9. Web 端懒加载“系统与版本中心”、L0 圆点、L2 安全横幅、Changelog `ToneSheet` 与按形态可复制升级命令。 | [release.yml](../.github/workflows/release.yml#L229)<br>[sync-deploy-manifests.sh](../scripts/sync-deploy-manifests.sh)<br>[main.go](../server/cmd/fdbased/main.go)<br>`server/internal/modules/*/migrate.go`<br>[Dockerfile](../Dockerfile)<br>[backup.go](../server/internal/core/ops/backup.go)<br>`server/internal/platform/updater/`<br>`server/internal/core/ops/`<br>[routes.go](../server/internal/api/ops/routes.go)<br>[service.go](../server/internal/modules/channels/service.go)<br>[webhooks.go](../server/internal/platform/webhooks/webhooks.go)<br>[App.tsx](../web/src/App.tsx)<br>[SettingsView.tsx](../web/src/components/SettingsView.tsx) | 1. `make check`（含 8 条 Go AST 红线 + Tone UI v1.3 + i18n + ≤200KB gzip）全绿；<br>2. 篡改 Manifest 1 bit 或降级 `seq` 被 100% 拦截；<br>3. `FDBASE_OFFLINE_MODE=true` 单测证明 0 次外网请求；<br>4. 容器内 `POST /api/v1/ops/backups` 产出真实 `mode == pg_dump` 并通过 `VerifyBackup`；<br>5. HA 2 节点并发重启迁移 0 锁冲突，且仅 1 节点外呼清单并成功向飞书/Webhook 推送更新卡片。 | **1.5–2 周** |
| **P1：全形态原子升级、安全回滚与 1-Command 发版** | **核心生产力**<br>生产级无损升级 | **P1.1 Docker & K8s 安全升级回滚**：<br>1. 交付宿主机 `fdbase-upgrade` CLI（Docker Compose 预检 + 真 `pg_dump` + Digest 拉取 + `/readyz` 看门狗自动回滚 + HA 逐台滚动）；<br>2. 完善 `fdbase` CLI `update check/plan`、`backup create/list/verify` 与 `doctor` 版本漂移检测；<br>3. K8s Helm 新增 `pre-upgrade` 备份/迁移 Job Hook、PDB、`preStop` 与 `release.yml` 自动推 OCI Chart。<br>**P1.2 Linux `systemd` A/B 原子切换**：<br>4. 改造 [install.sh](../deploy/systemd/install.sh) 落地 `/opt/fdbase/releases/<ver>` + `rename(2)` `current`/`previous` 软链 + Avahi TXT 刷新 + `fdbase-ctl restore` 逃生舱。<br>**P1.3 供应链双轨签名与 1-Command 发版**：<br>5. 补齐 `release.yml` Cosign Keyless + SLSA L3 + SPDX SBOM + 原子 `publish-manifest` + 冒烟验收；<br>6. 落地 `scripts/cut-release.sh`（`make release`）、`yank-release.yml`（`make yank`）、`manifest-heartbeat.yml` 与 `migrate_lint_test.go` SQL 静态门禁。 | `deploy/compose/`<br>[install.sh](../deploy/systemd/install.sh)<br>`deploy/helm/fdbase/templates/`<br>[release.yml](../.github/workflows/release.yml)<br>`server/cmd/fdbase/`<br>`server/internal/storage/migrate_lint_test.go`<br>`scripts/cut-release.sh` | 1. 模拟 Docker 注入崩溃镜像，60s 内自动回滚旧版本并恢复 `/api/v1/readyz=200`；<br>2. systemd 升级中模拟断电/启动失败，自动回切 `previous` 且 `fdbased` 全程未越权；<br>3. `cosign verify` 验证 GHCR 镜像与 OCI Helm 全部通过；<br>4. K8s 模拟迁移失败，Pre-Upgrade Job 中止发布且线上旧 Pod 零重启；<br>5. `make release` 与 `make yank` 端到端演练通过。 | **2–3 周** |
| **P2：OEM 一键升级、气隙离线与桌面端全闭环** | **企业与商业化护城河** | **P2.1 OEM Web 一键升级（特权分离）**：<br>1. 开发极简 Socket 激活守护进程 `fdbase-updater`（<1.5k LOC，`SO_PEERCRED` 校验 UID `10001` + 独立 Ed25519 验签 + SSE `Last-Event-ID` 断线续播）。<br>**P2.2 政企气隙内网闭环**：<br>2. CI 产出自包含 `.fdbpkg`（`tar.zst`）；实现 Web UI 流式分片上传、CLI `fdbase update import` 与 `fdbase mirror sync` 企业内网镜像站工具。<br>**P2.3 Electron 桌面端 + `fdbase-edge` 闭环（独立仓 [fdbase/desktop](https://github.com/fdbase/desktop)）**：<br>3. 修复 `main.ts` `probeServer()` 对接 `/api/v1/capabilities`（动态化 `min_desktop_version`/`hard_block_below`），激活 `launcher.js` 强更阻断；<br>4. 完成 `electron-updater` IPC/进度流 + `.blockmap` 差分 + 服务端内网代理 `/api/v1/desktop/releases/`；<br>5. 补齐 [fdbase/desktop `release.yml`](https://github.com/fdbase/desktop/blob/main/.github/workflows/release.yml) Rust `edge/` 构建、macOS 公证（Inside-Out 保护 `fdbase-edge`）与 Win Azure Trusted Signing。<br>**P2.4 国内镜像与生态商店自动化**：<br>6. 接入 `cn-releases.fdbase.com` 同步与 1Panel / CasaOS AppStore 自动 PR 流水线。 | `server/cmd/fdbase-updater/`<br>`deploy/systemd/fdbase-updater.{socket,service}`<br>[router.go](../server/internal/server/router.go#L370-L407)<br>[fdbase/desktop](https://github.com/fdbase/desktop)<br>`deploy/stores/{1panel,casaos}/` | 1. OEM Web UI 实测 1-Click 升级 + 故障自动回滚 + SSE 重连续播，且审计确认 `fdbased.service` 仍为 `ProtectSystem=strict`；<br>2. 物理断网环境通过上传 `.fdbpkg` 完成服务端升级并驱动内网桌面端完成差分升级；<br>3. 桌面端低于 `hard_block_below` 准确阻断，本地录制期间优雅延迟安装且 Windows 升级无 `EBUSY`；<br>4. 1Panel/CasaOS 稳定版发版后自动产出合规商店 PR。 | **2–3 周** |

---

> **架构师最终寄语**：本方案的核心不是把“一键更新按钮”硬塞进每个部署环境，而是用**一套零遥测静态签名控制面 + 双轨零信任验签 + PG17 65 表安全护栏**统一全栈认知，再按五种部署形态的物理边界采用各自最原生、最不可变、最可回滚的执行引擎。先用 P0（1.5–2 周）修补真实源码硬伤并上线高信噪比更新推送，即可立刻收获 80% 的业务价值；再顺势推进 P1/P2，即可将 FDBase 的发版与升级体验打磨至企业级自托管产品的行业顶尖水准。
