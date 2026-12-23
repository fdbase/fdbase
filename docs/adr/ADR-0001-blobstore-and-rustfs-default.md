# ADR-0001: 中立 BlobStore 存储抽象与 RustFS 默认开箱即用对象存储最佳实践

- **状态**：`Proposed`
- **日期**：2026-12-23
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #8
- **影响范围**：`server/internal/platform/drivers/` · `server/internal/core/kb/` · `server/internal/modules/cloudassets/` · `server/internal/modules/meetings/` · `server/internal/core/ops/` · `server/internal/config/` · `docker-compose.yml` · `deploy/**`

---

## 1. 背景与要解决的问题

当前 FDBase（`v0.3.0` 基线）的文件存储基于 `server/internal/platform/drivers/storage.go`（Go `os.Root` 内核级目录沙盒隔离）与 `server/internal/core/kb/vfs_service.go`（5MB 断点续传分片上传、磁盘水位熔断、Space 配额、HTTP `Range` 流式下载、防 XSS 响应头、`.trash` 回收站与 `.versions` 历史版本），在**单机形态下工程质量扎实、安全边界清晰**。

但随着 FDBase 在数据库层（标准 PG17 + 可选 `pgvector`）与业务层（Cordis 插件容器 + Profile/Patch）完成松耦合演进，存储层暴露出 5 项结构性瓶颈：

1. **VFS 与宿主机 POSIX 盘强绑定**：`VFSService` 直接持有 `*drivers.LocalRootStorage` / `*os.Root`，缺乏可替换的 `BlobStore` 抽象；历史版本仅靠整文件物理拷贝且硬限 `10 MiB`（`maxVersionSnapshotBytes`），无内容寻址去重（CAS），缺少残余分片与回收站的自动生命周期清理。
2. **多节点无状态 HA 被迫依赖共享 POSIX 卷（NFS / CephFS / EFS）**：`deploy/compose/docker-compose.prod.yml` 与 `deploy/helm/fdbase/` 在多副本模式下依赖 `ReadWriteMany` 卷，同时 `VFSService` 的上传会话锁与缓存仍在进程内内存维护，跨副本并发分片上传存在边界隐患。
3. **大文件传输与合并开销全压在控制面**：所有分片在 `CompleteUpload` 时需顺序 `io.Copy` 重新合并，带来双倍磁盘 I/O 与长耗时，且不支持可选客户端直传/直下（Presigned URL）。
4. **外部云资产 S3 适配器未闭环**：`server/internal/modules/cloudassets/adapter_s3.go` 的 `ResumableWrite` 目前在内存 `[]byte` 中缓冲全部分片再单次 `PutObject`（大文件有 OOM 风险，未走 S3 Multipart Upload），且同步进 `space_files` 的外部对象尚未与 `VFSService` 打通透明回源和 `<DataDir>/cache/assets` 本地 LRU 缓存。
5. **容灾与归档难以随数据规模线性扩展**：本地单盘缺乏纠删码（Erasure Coding）与对象级生命周期，`<DataDir>` 整包 `.tar.gz` 备份在数据量达到数十 GB 后不可持续。

与此同时，FDBase 坚持 **「代码层协议中立、交付层默认开箱即用（Batteries-Included）」** 的产品定位：不能把复杂的对象存储搭建与配置负担甩给普通用户，也不能把代码写死在单一对象存储厂商上。

---

## 2. 决策结论

### 2.1 引入中立的 `drivers.BlobStore` 能力接口（`s3` / `local` 双实现）

在 `server/internal/platform/drivers/` 新增统一的 `BlobStore` 抽象，代码层仅依赖标准 S3 协议（基于现有 `aws-sdk-go-v2/service/s3` + `netsec` SSRF 防护），不引入任何 RustFS 私有 SDK 或专有 API：

- **`s3` 驱动（推荐默认生产/HA 后端）**：兼容 RustFS、AWS S3、Cloudflare R2、Aliyun OSS、Tencent COS、Ceph RGW、SeaweedFS 等任意标准 S3 服务；原生支持流式 `Put`/`Get`/`GetRange`、Multipart Upload、以及在配置公网端点时自动启用的 Presigned URL。
- **`local` 驱动（零依赖本地 CAS 兜底）**：继续基于 `os.Root` 提供内容寻址本地存储，供纯单元测试、极简裸机单二进制或受限环境无缝退化。

### 2.2 将 RustFS 作为官方默认开箱即用对象存储最佳实践

遵循与内置 PostgreSQL 17 相同的交付哲学，在默认编排中内置 **RustFS（Apache-2.0）** 作为开箱即用对象存储：

- **协议与资源契合**：RustFS 采用 Apache-2.0 许可证（与 FDBase 100% 兼容，规避 AGPL/商业授权风险），Rust 单二进制、无 GC 抖动、空载内存占用低，适合单机、应用商店与企业集群。
- **启动期零手工配置**：`fdbased` 在启用 `s3` 后端启动时自动执行 `EnsureBucket`（`HeadBucket` → 不存在则 `CreateBucket`），并尝试配置未完成分片上传的自动清理策略（AbortIncompleteMultipartUpload），用户无需手工登录对象存储控制台。
- **随时可一键替换或降级**：企业客户已有 S3/OSS/R2/Ceph 时，只需修改 `FDBASE_S3_*` 环境变量并关闭内置 RustFS 容器即可无缝切换；极简环境设 `FDBASE_STORAGE_BACKEND=local` 即可零额外进程运行。

### 2.3 三层数据落位与职责划分

严禁将整个 `<DataDir>` 盲目迁入对象存储，而是按访问语义精确分层：

| 数据层 | 存储介质 | 承载内容 | 核心收益 |
| :--- | :--- | :--- | :--- |
| **元数据与目录树层** | **PostgreSQL 17**（`space_files` / `space_folders` / `space_file_versions`） | 路径树、权限、配额、版本链、软删除标记、对象 `blob_key` 指针 | 移动/重命名文件夹始终是 PG `O(1)` 事务，完全规避 S3 不擅长目录 Rename 的缺陷 |
| **不可变大对象层** | **`BlobStore`（默认 RustFS / S3，可切 `local`）** | Space 文件本体、全量历史版本快照、会议录音/音视频大文件、Refinery 副产物缓存、PG/系统备份归档 | 按内容寻址 `blobs/<org_id>/<sha256[0:2]>/<sha256>` 存储，天然去重、历史版本突破 10 MiB 限制、多副本无状态 HA 摆脱 NFS |
| **本地运行态与热缓存层** | **宿主机 `<DataDir>`（`os.Root` 隔离）** | `.master.key`（`0600`）、`runtime/*`、`git/*` bare mirrors、以及受容量上限控制的 `<DataDir>/cache/blobs/` 本地 LRU 热缓存 | 守住密钥与 POSIX 强依赖（Git 镜像、PID/Token），并为 Agent 提供微秒级热文件访问 |

### 2.4 传输模式分层（遵循 L0 / L2 渐进式披露）

- **L0 默认零配置模式（内网隔离）**：RustFS 仅监听容器/内网网络，不暴露公网端口；用户只需配置 FDBase 自身域名，浏览器上传/下载经 `fdbased` 纯流式零拷贝代理（`io.Copy` 直通 S3 Multipart / `GetObject` Range，不落本地盘、不攒内存）。
- **L2 高级性能模式（可选直传直下）**：当管理员在高级配置中设置 `FDBASE_S3_PUBLIC_ENDPOINT`（如 CDN / R2 / 公网 OSS 域名）时，大文件自动启用短期签名 Presigned URL 客户端直传/直下，将大带宽从控制面卸载。

### 2.5 Agent / Harness 与对象存储的协同策略

FDBase 的核心能力之一是 Agent 通过原生 Tool（`vfs_ls`/`vfs_glob`/`vfs_grep`/`vfs_read`）与沙盒工作目录操作 Space 文件。为避免对象存储破坏 Agent 体验，采用 **「Write-Through 热缓存 + 按需只读水合（Lazy Materialize）」**：

1. 文本类与高频小文件写入 `BlobStore` 时同步写入 `<DataDir>/cache/blobs/<sha256>`（受 LRU 容量配额控制），读取与 `vfs_grep` / `PreviewSheet` 优先命中本地缓存，未命中则透明回源拉取并回填。
2. 当 Agent 子进程或容器沙盒（`PiRPCRunner` / `ACPRunner` / `ContainerRuntime`）需要挂载 Space 目录时，依据 PG 目录树从本地 CAS 缓存通过只读硬链接（或按需拉取）物化工作区视图，既不占用双份磁盘，也不会将冷归档音视频全量同步进沙盒。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝 / 未作为主方案的原因 |
| :--- | :--- | :--- |
| **A. 维持纯本地 POSIX + HA 要求 NFS/CephFS** | 零新增组件，单机最简单 | HA 部署门槛高（许多云与机房无稳定 RWX 卷），大文件合并/版本去重/纠删码/备份扩展性均有硬天花板 |
| **B. 使用 MinIO 作为默认内置 S3** | 生态历史最久 | AGPLv3 及近年开源与功能策略收紧，与 FDBase 100% Apache-2.0 及 OEM 商用定位存在合规摩擦 |
| **C. 直接用 FUSE / s3fs 挂载对象存储替代 `os.Root`** | 对上层看似透明 | FUSE 在容器非 root + `cap_drop: [ALL]` 安全基线下权限冲突大，且弱一致性/目录扫描性能差，违背安全红线 |
| **D. 强绑定 RustFS 为不可替换的必选核心依赖** | 少写一套 `local` 适配 | 违背极简交付与架构中立公理，阻断已有 S3/OSS/R2 基础设施的企业客户接入 |

---

## 4. 架构边界与不变量（不可破坏红线）

1. **安全红线不变**：继续遵守 `AGENTS.md` 双 UID（`10001`/`10002`）、`cap_drop: [ALL]`、`no-new-privileges:true` 与零凭据入库；S3 访问密钥绝不写入 Git 或前端响应，必须经环境变量或 Vault 加密托管。
2. **AST 依赖红线不变**：`BlobStore` 定义于 `server/internal/platform/drivers/`，严禁反向依赖 `internal/core/*`、`internal/modules/*` 或 HTTP 框架。
3. **四态部署同源联动**：凡新增 `FDBASE_STORAGE_BACKEND` / `FDBASE_S3_*` 配置，必须同步更新 `.env.example`、`docker-compose.yml`、`deploy/compose/docker-compose.prod.yml`、`deploy/stores/1panel/`、`deploy/stores/casaos/`、`deploy/systemd/`、`deploy/helm/fdbase/`、`deploy/oem/` 并通过 `make verify-deploy`。
4. **现网平滑兼容**：已部署的本地盘 `<DataDir>/spaces/<slug>` 存量文件在未迁移前必须可读（按 `blob_key` 为空时回退旧本地路径读取），并提供幂等迁移命令将旧本地文件平滑归档至 `BlobStore`。
5. **与 `mod-cloud-assets` 职责解耦**：`drivers.BlobStore` 是 FDBase 自身主存储底座；`mod-cloud-assets` 负责挂载用户外部云盘/外部存储桶，两者可复用底层 S3 Multipart 能力，不互相耦合表结构。

---

## 5. 分阶段落地与迁移路径

### Phase 1：止血与底层复用（不改现网默认行为）
- 修复 `server/internal/modules/cloudassets/adapter_s3.go` 的 `ResumableWrite`：用 S3 Multipart Upload（`CreateMultipartUpload` / `UploadPart` / `CompleteMultipartUpload` / `AbortMultipartUpload`）替代内存 `sess.buf []byte`，消除大文件 OOM。
- 补齐 `VFSService` 对外部挂载文件（`storage_id IS NOT NULL`）的透明回源与 `<DataDir>/cache/assets` 本地 LRU 缓存。
- 补齐本地分片上传暂存目录（`runtime/uploads`）与超期回收站清理任务。

### Phase 2：`BlobStore` 抽象 + 默认开箱即用 RustFS 编排
- 在 `server/internal/platform/drivers/` 实现 `BlobStore` 接口、`LocalCASBlobStore` 与 `S3BlobStore`（支持流式 Multipart、Range、自动 `EnsureBucket` 与可选 Presigned URL）。
- 在 `space_files` 与 `space_file_versions` 增加可空 `blob_key` 字段（遵循 Expand-and-Contract 迁移规范），实现新写入走 `BlobStore`、旧数据按路径平滑兼容回退。
- 更新 `docker-compose.yml`（含 `make env-up`）、`deploy/compose/docker-compose.prod.yml`、`deploy/stores/{1panel,casaos}/`、`deploy/helm/fdbase/`、`deploy/systemd/` 与 `deploy/oem/`，提供开箱即用的 RustFS 默认配置与 `local`/外部 S3 切换开关。
- 移除多节点 HA 对 `ReadWriteMany` 共享卷的强制依赖（将上传会话元数据纳入 PG 或 S3 Multipart 原生状态）。

### Phase 3：全模态收口与 Agent 热缓存水合
- 将 `meetings` 音频、`refinery` 产物缓存与 `ops` 备份归档统一接入 `BlobStore`。
- 落地 `<DataDir>/cache/blobs/` LRU 缓存管理器与 Agent 沙盒只读硬链接按需水合机制。
- 提供 `fdbase storage migrate` 幂等迁移与一致性校验（SHA-256）工具。

---

## 6. 风险、验收标准与回滚/推翻条件

### 验收标准（进入 `Accepted` 并完成 Phase 2 时的硬门槛）
- [ ] `docker compose up -d` 零手工配置即可拉起 PG17 + RustFS + FDBase，启动日志自动完成 Bucket 初始化，完成上传、断点续传、Range 下载、版本回滚、软删恢复全链路 E2E。
- [ ] 切换 `FDBASE_STORAGE_BACKEND=local` 零 RustFS 进程可完整通过 `make check` 与 Conformance。
- [ ] 2 节点 HA 压测（无共享 NFS 卷）下，跨节点分片上传、下载、目录重命名与版本回滚 0 错误。
- [ ] `make verify-deploy` 覆盖全部 4 类交付形态校验通过。

### 回滚与推翻条件
- 若 RustFS 在目标硬件架构（如 `linux/arm64` OEM 设备）出现稳定性或内存回归，因代码层严格面向标准 S3 协议，可在不改一行业务 Go 代码的前提下将默认编排镜像切换为其他 Apache-2.0 S3 实现（如 SeaweedFS）或将对应形态默认切回 `local`。
