# ADR-0014: 个人/企业 AI-Native 双模式模块化数字化底座与 4 项架构裁决

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #37
- **追踪工单**：[#241](https://github.com/fdbase/fdbase/issues/241)（P0 子任务：[#242](https://github.com/fdbase/fdbase/issues/242) · [#243](https://github.com/fdbase/fdbase/issues/243) · [#244](https://github.com/fdbase/fdbase/issues/244) · [#245](https://github.com/fdbase/fdbase/issues/245) · [#246](https://github.com/fdbase/fdbase/issues/246)）
- **演进关系**：承接 [ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md)（三层自由度定界）、[ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md)（Layer 4 精装工程标准）、[ADR-0004](ADR-0004-open-enterprise-ontology.md)（企业数据本体与行动基座）、[ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md)（四物种正交定界与三档打包）、[ADR-0006](ADR-0006-workspace-suite-extraction-assessment.md)（办公套件物理拆仓评估）、[ADR-0008](ADR-0008-pure-plugin-project-management.md)（L2 重型外置插件底座）与 [ADR-0009](ADR-0009-100x-tables-official-plugin.md)（多维表旗舰工作台）；在完全保留 L1/L2 不可变安全微核与四物种物理正交宪法的前提下，正式立宪「个人/企业双模式模块化底座」产品定位、4 项关键架构裁决与 P0/P1 收口路线。
- **影响范围**：`server/` · `web/` · `deploy/` · `docs/` · `COMMERCIAL_LICENSE.md` · `github.com/fdbase/desktop` · `github.com/fdbase/registry` · `github.com/fdbase/workspace-suite` · `github.com/fdbase/{ios,android}`

---

## 1. 背景与要解决的问题

经过全栈跨仓源码独立交叉审计，FDBase 既有底盘（L1 锁死安全微核 + L2 开放协议与 `ext/wire` v2 + Cordis LIFO 容器 + `app_<slug>` Schema 隔离 + ~60 KB gzip Web 主壳与 L1 Tone IR / L2 Sandboxed iframe + 四物种正交定界）与 **「面向个人与企业的 AI-Native 数字化底座」** 战略方向已达到 **~80% 的一性原理对齐**，完全不需要推倒重来。

然而，在面向“开箱双模式 + 预制组合包 + 单插件自由装卸组合”的最后一公里，源码审计暴露出 **5 处单视角难以察觉的系统级跨端断链**，必须先立宪裁决再集中收口：

1. **2 档 `.fdbpkg` 插件托管在默认 Docker / `systemd` 部署下 4 重失效且与 Agent 沙盒职责错位**：
   - [adapters.go](../../server/internal/ext/supervisor/adapters.go) 硬编码 `ws://127.0.0.1:<port>`，跨容器连接必然 `ECONNREFUSED`；
   - 进程托管默认委托给 `fdbase-agent-supervisor`，而 [docker-compose.yml](../../docker-compose.yml) 将其锁死在 `fdbase-agent`（`internal: true`、零 PG17、零公网），导致一切依赖 `app_<slug>` 数据库或外网连接的 IM/连接器/应用插件必然失败；
   - 运行目录 `/data/runtime/plugins` 缺少 UID `10001` 与 UID `10002` 安全属组协作授权；
   - `installed.json` 只写不读且令牌签发强依赖 HTTP 用户 `Principal`，服务重启后已安装 2 档插件全部失忆。
2. **内置 L3 模块仅支持启动期静态 `FDBASE_PROFILE`，无法运行期热启停**：
   - 路由挂载、单模块迁移与后台任务队列仅在启动阶段解析一次 Profile，且 `config.go`/部署编排默认 `enterprise` 与 `extsdk` 默认 `fde` 倒挂，用户无法在不改环境变量与不重启的情况下自由开关模块。
3. **商店一键装卸与预制组合包（Preset）前后端全链路断链**：
   - 后端仅支持手动上传 `.fdbpkg`（缺少按 Registry slug 拉取验签安装接口），`ExtensionCatalogItem` 与 `ext/fitout/spec.go` 丢弃/缺失 `requires_plugins`，`fdbase/registry` 缺少声明式组合包编排层，前端插件中心与精装中心入口割裂。
4. **个人模式（`opc`）撞死 L1 高危审批棘轮，且 Web 壳层残留重度企业默认噪音**：
   - [service.go](../../server/internal/core/approvals/service.go) 对 `IsHighRisk` 无条件禁止自审（`403 ErrSelfApprovalForbidden`），导致单人个人模式高危 AI 动作永久卡死 `Pending`；
   - 前端硬编码 `approvals`/`dashboard` 为 `alwaysEnabled: true`，且知识库/空间/设置页大面积忽略 `org.mode`，个人开箱体验过重。
5. **前端编译期裁剪冲突与个人本机开箱断层**：
   - [vite.config.ts](../../web/vite.config.ts) 在 `VITE_FDBASE_PROFILE=fde` 下编译期剪空 4 个原本已 `React.lazy()` 的办公视图（实测仅省 `< 3 KB`，却彻底阻断单一发行包运行期启用）；
   - `fdbase/desktop` 严守零内嵌 PG 红线，而默认 Compose 拉起含 RustFS 的 4 容器对纯个人本机过重，导致个人开箱缺少低门槛引导链路。

---

## 2. 决策结论

### 2.1 核心定位与三条产品策略

FDBase 正式确立为 **「面向个人与企业的 AI-Native 数字化底座（Personal / Enterprise AI-Native Modular Digital Base）」**，全生态严格贯彻三条核心产品策略：

1. **策略一（非底座业务全可定制、不强求内置）**：主仓仅永久固守极薄不可变 L1 安全微核、L2 标准协议与数据/知识/本体/工作流基础底座；所有垂直行业应用、协同办公套件、外部通道与连接器均保持可插拔定制，不强求打包进默认开箱。
2. **策略二（同源单二进制双模式开箱 + 零迁移原地升级）**：同一套静态 Go 二进制与前端产物在开箱初始化即明确区分为 **「个人模式（Personal / `opc`）」** 与 **「团队/企业模式（Enterprise / `enterprise`）」**，前者提供单人零打扰体验与受控二次确认自批，后者开启完整多成员 RBAC、Space ACL、双人复核 HITL 与审计治理；个人工作区可随时零停机、零数据迁移原地升级为企业模式。
3. **策略三（预制插件组合包 Preset + 单插件自由装卸组合）**：开箱与统一扩展中心提供面向不同场景的官方/社区 **预制插件组合包（Preset）** 一键装配；同时任何内置 L3 模块与外置插件均可按需自由安装、启用、停用、卸载与自由组合，**所有停用/卸载操作严格遵守绝不 `DROP TABLE` 铁律**，随时重装即可无损恢复既有数据。

```mermaid
flowchart TB
    subgraph MODES["同源单二进制 · 双模式开箱与原地无痛升级"]
        M_OPC["个人模式 Personal (org.mode=opc)<br/>单人安静壳 · 二次确认自批 · 精简 local 存储"]
        M_ENT["团队/企业模式 Enterprise (org.mode=enterprise)<br/>多成员 RBAC/ACL · 强制双人 HITL · S3/HA/K8s"]
        M_OPC -->|"零迁移原地升级 + 自动刷新 ui-manifest"| M_ENT
    end

    subgraph ORCH["声明式编排与统一扩展中心 (ADR-0005 四物种正交)"]
        PRESET["fdbase/registry/presets/<br/>纯清单指针: mode + builtin_modules + plugins + templates + theme"]
        APPLY["控制面 apply-preset (Kahn 拓扑编排)<br/>装后各模块/插件仍可独立启停与卸载 (绝不 DROP TABLE)"]
        PRESET --> APPLY
    end

    subgraph RUNTIME["运行态分层托管边界"]
        BUILTIN["内置 L3 模块 (Phase 1 单包懒加载)<br/>PG instance_plugin_states 动态热启停 + 按需 Migrate"]
        T2_HOST["单机 Docker / systemd / NAS<br/>独立 fdbase-plugin-supervisor (UID 10002 + role_app_slug + netsec)"]
        AGENT_HOST["专职 Agent 沙盒 (隔离不变)<br/>fdbase-agent-supervisor (internal:true 零 DB 零公网)"]
        K8S_HOST["K8s 企业集群 (容器不可变红线)<br/>网页限 1 档模板/主题 + 内置热启停; 3 档 OCI 走 Helm/GitOps/Operator"]
    end

    subgraph DESKTOP["个人端开箱三入口 (Desktop <3,000 LOC · 零内嵌 PG)"]
        D1["1. 官方个人云托管"]
        D2["2. 本机一键引导 (docker-compose.personal.yml / fdbase local up)"]
        D3["3. 局域网 mDNS / 连接 NAS 或 VPS"]
    end

    MODES --> ORCH
    APPLY --> BUILTIN
    APPLY --> T2_HOST
    APPLY -.-> K8S_HOST
    DESKTOP --> MODES
```

### 2.2 裁决 1（采纳选项 A）：2 档 `.fdbpkg` 容器托管边界与 `fdbase-plugin-supervisor` 独立沙盒

- **单机 Docker / `systemd` / NAS 形态**：
  - **保留 `fdbase-agent-supervisor` 原有极严安全边界不变**：继续专职 Agent 沙盒执行，锁死在 `fdbase-agent`（`internal: true`）纯内网，零数据库访问、零公网出站。
  - **新增独立托管服务 `fdbase-plugin-supervisor`**：专职承载经 Ed25519 验签的 2 档轻量 `.fdbpkg` 代码插件，运行于非 root **UID `10002`** + `cap_drop: [ALL]` + `no-new-privileges:true` + `read_only` 根文件系统，通过独立 UDS Socket（`FDBASE_PLUGIN_SUPERVISOR_SOCKET`，如 `/var/run/fdbase/plugin-supervisor.sock`）与控制面通信；仅接入 `fdbase-internal` 网络供受限 PostgreSQL 角色 `role_app_<slug>` 访问其专属 `app_<slug>` Schema，且一切公网出站强制经 `netsec` 出网域名白名单代理；严禁访问 `<DATA_DIR>/.master.key`（`0600`，属主 `10001`）。
  - **同步闭环 4 重修复**：`buildLocalWireWSURL()` 改读 `cfg.GatewayURL` 支持跨容器 `ws`/`wss` 互联；补齐 `/data/runtime/plugins` 跨 `10001`/`10002` 安全权限与 `systemd` `ReadWritePaths`；新增 `RestoreFromDisk(ctx)` 与最小作用域 `ext:manage:<slug>` 无头系统令牌 `IssueSystemPluginToken(ctx, slug)` 实现重启自动幂等恢复。
- **Kubernetes 企业集群形态**：
  - **坚守云原生容器不可变与多副本 HA 红线**：默认禁用容器内动态拉起下载二进制（保持 `ErrLocalExecDisabled`）；网页控制台内支持 1 档声明式蓝图/模板/主题、内置 L3 模块运行期热启停与 3 档外部插件接入配置；2 档/3 档重型代码插件一律通过 **Helm / GitOps** 或后续配套轻量 **K8s Plugin Operator** 以标准不可变 Pod 交付。

### 2.3 裁决 2（采纳选项 A）：个人本机开箱体验与桌面端零内嵌 PG 红线

- **永久死守两项桌面端宪法**：[`fdbase/desktop`](https://github.com/fdbase/desktop) Electron 主进程非测试代码严格 **`< 3,000 LOC`**，**严禁内嵌 PostgreSQL、SQLite 降级双栈或打入 Docker 守护进程**（延续 `DECISIONS #2`、`#3`）。
- **桌面首屏提供清晰三入口（零膨胀破除开箱断层）**：
  1. **官方个人云托管**（预留一键登录入口，面向零运维个人用户与商业增值）；
  2. **本机一键引导**（自动检测本机 Docker / OrbStack / Podman 环境，引导拉起极简 `deploy/compose/docker-compose.personal.yml` 或一键运行 `fdbase local up`，自动探测配对 `127.0.0.1`）；
  3. **连接已有服务器**（局域网 mDNS 自动发现或手动填写自有 NAS / VPS / 团队地址）。
- **配套个人轻量化运行基座**：提供 `deploy/compose/docker-compose.personal.yml`（仅 `postgres:17` + `fdbase` + `FDBASE_STORAGE_BACKEND=local` 省去 RustFS 内存开销，并兼容 `fdbase-plugin-supervisor`）与 `fdbase local up|down|status` 本机 CLI（自动生成 `0600` 随机密钥 `.env` 且零明文日志泄漏，`down` 保留数据卷）。

### 2.4 裁决 3（采纳选项 A）：Preset 预制组合包在四物种体系中的归位

- **严守 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 四物种物理不混装铁律**：代码插件（Plugin）、业务模板（Template）、主题/白标（Theme/Brand）与无头换壳（Headless）在物理包格式与安全生命周期上保持彻底正交，**绝不允许向单一 `.fdbpkg` 内嵌多个代码插件二进制**。
- **在 `fdbase/registry` 引入纯声明式 `presets/` 清单指针层**：
  - 每个 Preset 仅是一份轻量 JSON 清单指针，声明目标 `mode`（`opc` / `enterprise`）、`builtin_modules[]`、`plugins[]`（含版本约束）、`templates[]` 与 `theme`，零可执行代码、零大体积资产混装，随 Registry Ed25519 索引一并验签。
  - 服务端提供 `POST /api/v1/extensions/presets/apply` 编排器，自动解析模板的 `requiresPlugins` 依赖并按 **Kahn 拓扑序** 依次启用内置模块、拉取验签并启动外置插件、物化业务模板与应用主题。
  - **装后彻底解耦**：Preset 仅是初始装配清单而非永久锁死套装；安装完成后，用户可在统一扩展中心对其中任意单个模块、插件、模板或主题独立停用、卸载或替换，且绝不 `DROP TABLE`。
  - **气隙离线兜底**：离线环境由 CLI 根据 Preset 清单导出所引用的独立 `.fdbpkg` 合集目录，导入时沿同一验签与编排链路执行。

### 2.5 裁决 4（采纳选项 A）：内置办公模块两阶段过渡与单一懒加载 Web 包

- **Phase 1（先热插拔收口，2–3 周打通完整体验）**：
  - **废除 `VITE_FDBASE_PROFILE=fde` 作为默认发行包的静态编译期裁剪**：[vite.config.ts](../../web/vite.config.ts) 默认产出**单一全量懒加载 Web 包**（全部办公与重型视图维持 `React.lazy()` 独立分包，主包入口 `dist/assets/index-*.js` 保持实测 `~60 KB gzip`，严格 `≤ 200 KB gzip` 红线），确保用户随时在运行期启用任意内置模块而无需重新构建镜像。
  - **内置 L3 运行期热启停**：新增 PG 核心表 `instance_plugin_states`，将现有 4 个内置办公模块（`hub-chat`、`meetings`、`calendar`、`projects`）及其他可选内置 L3 模块纳入运行期动态路由门禁、按需单模块 `Migrate` 与动态 `jobPool` 生命周期管理；个人极简与企业底座 Preset 默认关闭办公套件，选用“全能工作台 Preset”即可秒级热开启。
- **Phase 2（待外置链路稳定后再物理迁出主仓）**：
  - 待 **P0-1**（2 档托管全链路）、**P0-3**（Registry 一键装卸与 Preset 编排）、**P1-2**（iOS/Android 外置插件协议闭环）及独立仓 `github.com/fdbase/workspace-suite` 在 Docker / Web / Mobile 生产验证稳定后，再按 [ADR-0006](ADR-0006-workspace-suite-extraction-assessment.md) 与既有的 `AdoptExternalPluginTables` 零停机 `SET SCHEMA app_<slug>` 机制，将休眠的 4 个内置办公模块彻底物理移出 `fdbase/fdbase` 主仓。

---

## 3. 备选方案与权衡

| 裁决点 | 采纳方案（选项 A） | 拒绝方案（选项 B） | 拒绝原因 |
| :--- | :--- | :--- | :--- |
| **裁决 1：2 档插件容器托管边界** | 单机 Docker/`systemd`/NAS 设独立 `fdbase-plugin-supervisor`（UID `10002` + `role_app_<slug>` + `netsec`）；K8s 严守不可变红线走 Helm/GitOps/Operator | K8s 同样部署有状态 `fdbase-plugin-supervisor` Pod + PVC 共享目录在容器内动态执行下载二进制 | 破坏云原生不可变容器安全合规审计底线，且引入多副本 HA 调度一致性、共享卷锁竞争与容器逃逸放大风险。 |
| **裁决 2：个人本机开箱与桌面端** | 守住 Desktop `<3,000 LOC` 与零内嵌 PG，首屏三入口（官方个人云 / 本机一键引导 `docker-compose.personal.yml` 或 `fdbase local up` / 局域网 mDNS 或 NAS/VPS） | 引入 SQLite/PGlite 嵌入式双数据库，或将便携 PG17 打入桌面安装器 | 直接推翻 `DECISIONS #2/#3` 标准 PG17 单真源宪法，制造双 SQL Dialect / 迁移维护黑洞或 ~200 MB 桌面安装器运维泥潭。 |
| **裁决 3：Preset 预制组合包归位** | `fdbase/registry` 纯声明式 `presets/` 清单指针层 + 控制面 `apply-preset` 拓扑安装，四物种物理正交 | 扩展 `.fdbpkg`（Fit-Out 包）直接内嵌多个代码插件二进制与业务资产 | 击穿 `ADR-0005` 四物种正交边界，导致单包体量暴涨、违反单架构轻包限制，且单插件无法独立升级、替换或卸载。 |
| **裁决 4：内置办公模块过渡节奏** | Phase 1 单包懒加载 + `instance_plugin_states` 运行期热启停；待 P0-1/P0-3/P1-2 与外置 `workspace-suite` 稳态后再执行 Phase 2 物理删除 | 立即从主仓物理删除 4 个内置办公模块，强制全量切换至外置 `workspace-suite` | 在 2 档托管、Registry 编排与移动端 `mobile_fallback` 未闭环前贸然硬切，将导致办公套件在 Docker/Web/Mobile 全面中断，风险不可控。 |

---

## 4. 架构边界与不变量（红线）

1. **L1 安全微核与双 UID 物理隔离零退让**：
   - `fdbased`（UID `10001`）独占 `<DATA_DIR>/.master.key`（`0600`）；`fdbase-agent-supervisor` 永久锁死 `internal: true` 零 DB 零公网；`fdbase-plugin-supervisor` 运行于 UID `10002` + `cap_drop: [ALL]` + `no-new-privileges:true` + `read_only`，仅能通过受限 `role_app_<slug>` 访问自身 Schema 并强制经 `netsec` 出网。
   - 无头启动恢复令牌 `IssueSystemPluginToken(ctx, slug)` 作用域严格锁死为 `ext:manage:<slug>`，禁止签发全局管理凭证。
2. **个人模式单人自批绝不降级多用户零信任**：
   - `enterprise` 模式（即使仅 1 名成员）与任何活跃 `owner/admin > 1` 的组织，高危动作自审必须 **100% 返回 `403 ErrSelfApprovalForbidden`**；
   - 仅当 `org.Mode == "opc" && activeApprovers == 1 && self_confirm_ack == true` 同时成立时允许唯一 Owner 自批，且必须在不可篡改 `audit_logs` 中落盘 `single_owner_self_approved`；一旦新增管理员或升级至 `enterprise`，立即自动恢复强制双人复核，且禁止多成员组织（活跃用户 `> 1`）降级回 `opc`。
3. **数据主权与卸载永不删表**：
   - 任何内置模块停用、外置插件卸载或 Preset 切换，**严禁执行 `DROP TABLE` 或 `DROP SCHEMA`**（外置插件仅撤权 `NOLOGIN`），确保重新启用/安装即可无损恢复历史业务数据。
4. **端侧轻量与主包预算红线**：
   - `fdbase/desktop` Electron 主进程非测试代码永久 `< 3,000 LOC`、零内嵌 PG；
   - Web 单一全量懒加载发行包的主入口 `dist/assets/index-*.js` 严格守住 `≤ 200 KB gzip`（实测基线 `~60 KB`），严格通过 Tone UI v1.3 与 HCI v2.0 守卫（[FRONTEND_DESIGN_PRINCIPLES.md](../FRONTEND_DESIGN_PRINCIPLES.md)）。
5. **四物种正交与许可边界对齐**：
   - 严守 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 代码/模板/主题/无头物理分界与 `DECISIONS #25`（[COMMERCIAL_LICENSE.md](../../COMMERCIAL_LICENSE.md)）分层开源许可边界，全生态商店清单与仓索引保持零漂移。

---

## 5. 分阶段演进路线与验收门禁（P0-1 ~ P0-5 · P1-1 ~ P1-4）

### 5.1 P0 阻断级收口（Tracking Issue [#241](https://github.com/fdbase/fdbase/issues/241)）

| 编号 | 关联 Issue | 核心交付范围 | 可机验验收门禁 |
| :--- | :--- | :--- | :--- |
| **P0-1** | [#242](https://github.com/fdbase/fdbase/issues/242) | 2 档 `.fdbpkg` 插件监督器 4 重修复与 `fdbase-plugin-supervisor` 独立沙盒拆分：`buildLocalWireWSURL` 改读 `GatewayURL`、`RestoreFromDisk` + 无头受限令牌 `ext:manage:<slug>`、Compose/`systemd` 拆分 `fdbase-plugin-supervisor`（UID `10002` + `role_app_<slug>` + `netsec`）并补齐 `/data/runtime/plugins` 属组权限 | `go test -race -count=1 ./internal/ext/supervisor/... ./internal/bootstrap/... ./internal/config/...`、`make verify-deploy`、`make check` 全绿；`fdbase-agent-supervisor` 仍保 `internal: true` |
| **P0-2** | [#243](https://github.com/fdbase/fdbase/issues/243) | 内置 L3 模块运行期热启停：新增 PG 核心表 `instance_plugin_states`、动态路由中间件门禁、按需单模块 `Migrate` 与动态 `jobPool` 注册、`POST /api/v1/extensions/builtin/{slug}/{enable,disable}` + `ui_manifest_changed` SSE 广播、统一默认中性 Profile 口径 | `-race` 集成测试覆盖 `disabled → enable → migrate → 200 → disable → blocked → re-enable`（零 `DROP TABLE`）、`make openapi`、`make check` 全绿 |
| **P0-3** | [#244](https://github.com/fdbase/fdbase/issues/244) | 商店一键装卸 + 声明式 Preset 编排 + 统一扩展中心：`fdbase/registry` 新增 `presets/` 清单指针；后端恢复 `requires_plugins` 与 `RequiresPlugins`，落地 `registry/install`（Ed25519 验签）与 `presets/apply`（Kahn 拓扑）；前端合并 `PluginCenterTab` + `FitoutCenterTab` 为统一双 Tab 扩展与组合中心并补 `getUIManifest` 主动刷新兜底 | Go `-race` 拓扑/验签/卸载不删表单测全绿；`pnpm --dir web test && pnpm --dir web build`（主包 `≤ 200 KB gzip` + `hci-guardrails`）、`make openapi`、`make check` 全绿 |
| **P0-4** | [#245](https://github.com/fdbase/fdbase/issues/245) | 个人模式高危审批解死锁 + `org.Mode` 后端收口 + Web 安静默认壳：仅当 `opc && activeApprovers == 1 && self_confirm_ack` 允许自批并审计 `single_owner_self_approved`；统一 `org.Mode` 默认值并阻断多成员降级 `opc`；解除 `approvals`/`dashboard` 硬编码常驻，派生 `isPersonalMode` 收敛 Spaces/Settings 噪音，原地升级企业自动 `refreshWorkspace()` | `-race` 安全矩阵单测覆盖 5 组边界条件（含 2 审批人 & Enterprise 1 人必返 `403`）；`pnpm --dir web test && pnpm --dir web build`、`make openapi`、`make check` 全绿 |
| **P0-5** | [#246](https://github.com/fdbase/fdbase/issues/246) | 单一全量懒加载 Web 包（废除默认 `fde` 静态裁剪）+ `deploy/compose/docker-compose.personal.yml`（PG17 + `local` 存储免 RustFS）+ `fdbase local up\|down\|status` CLI（`0600` 随机 `.env` 零日志泄露）+ `fdbase/desktop` 三入口个人开箱引导 + P1-4 应用商店清单与 `COMMERCIAL_LICENSE.md` 同步修正 | `go test -race -count=1 ./cmd/fdbase/...`、`make verify-deploy`、`make check-docs`、`make check` 全绿；`fdbase/desktop` `pnpm test` + `< 3,000 LOC` + `hci-guardrails` 全绿；Web 主包 `≤ 200 KB gzip` |

### 5.2 P1 关键体验演进与 P2 长期规划

| 编号 | 优先级 | 核心演进目标 | 阶段验收标准 |
| :--- | :---: | :--- | :--- |
| **P1-1** | `P1` | **`org.mode` 全栈体验彻底收口**：后端封装 `DefaultSpaceResolver` 收敛单人默认空间（消除 `org-all` 叠加冗余）；前端开箱向导加入「预制插件组合选择」步骤，补齐多维表/知识库个人模式零企业噪音交互与原地升级后的团队插件引导抽屉 | 个人开箱 3 步直达工作台无企业黑话；原地升级企业后自动刷新 `ui-manifest` 并可一键开启协作插件 |
| **P1-2** | `P1` | **移动端（`fdbase/ios` & `fdbase/android`）外置插件协议闭环**：服务端 `ui_manifest.go` 兼容推导 `render_tier`/`render_mode`；L2 契约补齐动态 `tone_ir_endpoint`；为 `workspace-suite` 4 插件补全 `mobile_fallback` 与 L1 摘要；双端接通 `ToneIRCallbacks`、按 `org.mode` 隐藏审批 Tab 并支持动态外置插件入口 | 移动端完整展示外置 `ext-pm` 与 `workspace-suite` L1 摘要/交互且 `docs/contracts/mobile/` 零漂移 |
| **P1-3** | `P1` | **主仓物理瘦身 Phase 2 与全量 Registry 覆盖**：按 [ADR-0006](ADR-0006-workspace-suite-extraction-assessment.md) 先迁出 `channels` 3 遗留驱动与 `cloudassets` OAuth，将全部官方外置插件与 `workspace-suite` 4 插件上架 `fdbase/registry`；待 P0-1/P0-3/P1-2 稳定后，物理移出主仓 4 个内置办公模块 | `fdbase/registry` 100% 覆盖官方插件与 `workspace-suite`；主仓物理删除内置办公模块后存量实例可经 `AdoptExternalPluginTables` 零停机无损接管 |
| **P1-4** | `P1` | **生态许可与商店清单零漂移治理**：修正 CasaOS / 1Panel 商店清单许可文案（对齐 `DECISIONS #25` `FDBase Open Source License`）与镜像版本，同步 `COMMERCIAL_LICENSE.md` 全组织多仓索引并澄清单租户对外阅读门户/访客豁免与个人换肤 vs 商业去标白标边界（随 P0-5 优先落地） | `deploy/stores/{casaos,1panel}/` 与 `COMMERCIAL_LICENSE.md` 无过期 `100% Apache-2.0`/`0.3.0` 残留，`make verify-deploy` & `make check-docs` 全绿 |
| **P2** | `P2` | **长期演进增强**：按需接通 Tier 1.5 Trusted ESM 生产宿主（承载 `@fdbase/plugin-tables-pro` 等官方重型前端）；点亮剩余 3 个 `planned` 槽位（`space.fileAction`、`hub.toolRenderer`、`hub.contextProvider`）与移动端动态底栏；将 `instance_plugin_states` 纳入 L5 Overlay 差量导出，并为桌面端内网自签 WOPI 补齐 TLS Pin | 按需分阶段立项，不阻断 P0/P1 交付闭环 |

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：
  1. *`fdbase-plugin-supervisor` 权限配置不当导致跨进程越权访问 `.master.key`* → `.master.key` 严格保持 `10001:10001` `0600`，`fdbase-plugin-supervisor` 仅挂载受限插件运行目录与专属 UDS，且由容器/CI 安全门禁与单测持续校验；
  2. *个人模式自批逻辑回归导致多用户/企业高危审批旁路* → 强制由 L1 `core/approvals` 后端硬校验 `org.Mode == "opc" && activeApprovers == 1 && self_confirm_ack`，配齐 5 组 `-race` 负向安全矩阵单测作为永久棘轮；
  3. *单一全量懒加载 Web 包意外引入同步静态导入撑破主包预算* → 保持 `vite.config.ts` 分包策略与 CI 主包 `≤ 200 KB gzip` 硬门禁；
  4. *气隙离线客户无法在线拉取 `fdbase/registry/presets/`* → 保留本地 `.fdbpkg` 上传兜底并提供 Preset 离线合集包导出工具。
- **总体验收标准**：
  1. 立宪阶段：本 ADR、`docs/adr/README.md` 与 `docs/DECISIONS.md` #37 合入，`make check-docs`（含 `--base` 只追加校验）100% 通过，Tracking Issue [#241](https://github.com/fdbase/fdbase/issues/241) 与 5 个 P0 子 Issue（[#242](https://github.com/fdbase/fdbase/issues/242)–[#246](https://github.com/fdbase/fdbase/issues/246)）建卡关联完毕；
  2. 工程收口阶段：P0-1 ~ P0-5 全部合入并通过各自 `-race` 单测、`make verify-deploy`、`make check` 与端侧门禁，实测跑通「个人开箱 → 选 Preset → 单人无死锁操作 → 装卸插件不丢表 → 原地升级企业恢复双人审批」端到端闭环。
- **回滚 / 推翻条件**：
  - 核心双模式定位、四物种物理正交、卸载不删表与 L1 安全红线为长期宪法，原则上不回滚；
  - 若未来 Kubernetes 生态形成成熟的零信任声明式插件运行时标准，可在不削弱单机 `fdbase-plugin-supervisor` 与容器不可变底线的前提下，通过独立 K8s Plugin Operator 演进扩展 2 档/3 档集群体验，无需推翻本 ADR。
