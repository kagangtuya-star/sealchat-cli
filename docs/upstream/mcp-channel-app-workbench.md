# MCP 增强工程设计：频道应用管理与布局频道（工作台）

> 版本：设计稿 v1（面向直接实现）
> 日期：2026-12-11
> 源码基线：`stable-dev` @ `ff5b9014e6cd7d1b3836bc69152b8e9c92c0ecb5`
> 适用对象：后续实施本方案的开发者 / AI 编码 Agent（例如 Claude）

本文档定义 SealChat MCP 的两项增强能力：

1. **频道应用管理（Channel App Management）**：完整覆盖平台级模板（应用包 ZIP + 普通 URL/HTML）、世界级应用库治理、世界/频道实例安装与显示设置、传统网页控件、以及外部网关 / 平台共享后端 Token 签发。
2. **频道布局模式（Channel Workbench）**：完整覆盖布局频道状态读取、展示形态切换、布局全量保存、原子增量网格编辑、导出/导入文档绑定及 GM 实时展示控制。

两项能力共享同一套 MCP 基础设施扩展，**建议在一次连贯开发任务中一并实现**。

---

## 1. 目标与背景

### 1.1 业务目标

1. **支持本地开发测试 → CLI 包装 MCP → 远端一键部署**：开发者在本地使用 `tools/channel-app` 完成开发、校验与 `pack` 后，未来将通过包装 SealChat MCP 的 CLI 工具，直接将 ZIP 应用包推送到指定 SealChat 实例的目标世界或平台模板库，自动完成授权、配置、实例安装、必要 Token 签发，以及将应用实例装配进目标频道的布局工作台。
2. **完整复用原生业务语义**：严禁在 MCP 层重造第二套权限、存储、校验或广播逻辑；全部写操作必须复用现有 `service` / `api` 核心流程，确保与前端 UI（含提交 `722bf259a` 重构后的统一安装与世界应用治理）行为 100% 一致。
3. **严格安全与向后兼容**：
   - 保持现有 43 个 MCP 工具、24 个 Scopes、旧 Personal API Key 及 OAuth Grant 完全兼容；
   - 新模块与高危额外授权全部默认关闭，旧 Key 不自动扩权；
   - 不新增数据库表或 schema 迁移，不新增第三方 Go/npm 依赖。

### 1.2 仓库约束提醒（实施前必读）

实施时须遵守根目录 `AGENTS.md` 以及 `api/AGENTS.md`、`service/AGENTS.md`、`ui/AGENTS.md`：

- `service/` 严禁依赖 `*fiber.Ctx`；
- `api/` 仅承载传输解析、鉴权桥接、广播与错误映射，不重复核心业务规则；
- **严禁记录敏感凭据**：`secrets`、一次性明文 Token（`scapp_` / `scrb_`）、Bearer Key 禁止写入任何日志；
- **`.gitignore` 提示**：仓库 `.gitignore` 忽略新建 `*_test.go`，若需提交测试请留意规则，未获用户明确要求不得擅自 `git add -f`；
- 实施前应重新核对文中提到的现有函数位置，不按行号机械修改。

---

## 2. 总体架构与端到端 CLI 部署闭环

```mermaid
flowchart LR
  Local["本地 tools/channel-app<br/>validate / build / check-backend / pack"] -->|1. catalog 获取远端 runtimeLimits| Read["channel_app_read"]
  Local -->|2. multipart 上传 ZIP| Upload["POST /api/v1/mcp/uploads?profile=channel_app"]
  Upload -->|uploadId| Manage["channel_app_manage"]
  Manage -->|世界级幂等部署| World["world_install<br/>导入/升级 + 授权配置 + 确保实例"]
  Manage -->|平台级发布/升级| Platform["platform_template_create / update<br/>自动刷新跟随世界"]
  Manage -->|按需签发凭据| Token["world_token_reset (scapp_)<br/>platform_template_backend_set (scrb_)"]
  World -->|instanceId| WB["workbench_edit<br/>patch_layout / apply_document + set_mode"]
```

### 2.1 工具分组决策（2 组共 4 个工具，读写分离）

SealChat 现有 MCP 框架（`api/mcp_handler.go`）将 `Annotations.ReadOnlyHint`、`tools/list` 过滤、`WritesPerMinute`（30/min）写限流、`mcp_write` 审计日志与 OAuth `insufficient_scope` 均绑定在 `mcpToolSpec` 上。因此按既定惯例采用**读写分离的 2 组共 4 个工具**：

| 模块 | 只读工具（`readOnlyHint: true`） | 写入工具（`readOnlyHint: false`） |
| --- | --- | --- |
| 频道应用管理 | `channel_app_read` | `channel_app_manage` |
| 频道布局模式 | `workbench_read` | `workbench_edit` |

- 原有 `embed_read`、`embed_catalog`、`embed_save`、`embed_delete` 保持不变；仅对 `embed_read` 的 DTO 增量增加可选 `app` 字段，使其也能识别频道中的应用实例。

---

## 3. 配置、Scopes 与共享 MCP 基础设施改动

### 3.1 `utils/config_mcp.go` 新增模块与 Scopes

在 `utils.MCPConfig` 中增量添加字段（YAML/JSON 缺省均为关闭状态，无需数据迁移）：

```go
ChannelApp      string `json:"channelApp" yaml:"channelApp"`           // off | read | write
ChannelAppAdmin bool   `json:"channelAppAdmin" yaml:"channelAppAdmin"` // extra: channel_app:admin
ChannelAppToken bool   `json:"channelAppToken" yaml:"channelAppToken"` // extra: channel_app:token
Workbench       string `json:"workbench" yaml:"workbench"`             // off | read | write
```

在 `MCPScopeCatalog` 追加 6 个 Scope：

| Scope ID | Description | Extra | 开放条件（`AllowedScopes()`） |
| --- | --- | --- | --- |
| `channel_app:read` | 读取频道应用目录、世界应用、运行限制与实例信息 | `false` | `ChannelApp == "read" \|\| ChannelApp == "write"` |
| `channel_app:write` | 导入、配置、安装、更新和卸载世界及频道应用 | `false` | `ChannelApp == "write"` |
| `channel_app:admin` | 创建、更新、归档和删除平台级频道应用模板（仍需平台管理员权限） | `true` | `ChannelApp == "write" && ChannelAppAdmin` |
| `channel_app:token` | 签发或轮换频道应用外部网关及平台共享后端连接凭据（返回一次性明文 Token） | `true` | `ChannelApp == "write" && ChannelAppToken` |
| `workbench:read` | 读取频道布局模式、网格布局、导出文档与展示状态 | `false` | `Workbench == "read" \|\| Workbench == "write"` |
| `workbench:write` | 切换频道布局模式、编辑保存网格面板与控制 GM 展示状态 | `false` | `Workbench == "write"` |

同步更新：
- `NormalizeMCPConfig`：将 `&c.ChannelApp`、`&c.Workbench` 加入默认 `"off"` 列表；
- `ValidateMCPConfig`：校验 `c.ChannelApp`、`c.Workbench` 属于 `off | read | write`；
- `config.yaml.example`：在 `mcp:` 注释中说明可选字段（默认 `off`/`false`）；
- 前端 [ui/src/api/mcp.ts](file:///E:/Code/go/sealchat/ui/src/api/mcp.ts) 与 [ui/src/views/admin/AdminMCPSettings.vue](file:///E:/Code/go/sealchat/ui/src/views/admin/AdminMCPSettings.vue)：
  - `MCPConfig` 接口与 `draft` 增加 `channelApp`, `channelAppAdmin`, `channelAppToken`, `workbench`；
  - `modules` 列表增加「频道应用（`channel_app:read / channel_app:write`）」与「布局频道（`workbench:read / workbench:write`）」；
  - 「额外授权（默认关闭）」区块增加 `channel_app:admin`（`:disabled="draft.channelApp !== 'write'"`）和 `channel_app:token`（`:disabled="draft.channelApp !== 'write'"`）两个勾选框并写明风险说明。
  - 注：个人 API Key 页与 OAuth 授权确认页直接从后端 `utils.MCPScopeCatalog` 拉取目录，无需硬编码。

### 3.2 `api/mcp_handler.go` 基础设施小幅增强

需做两处向后兼容的增强（不改变任何现有错误响应格式）：

1. **结构化错误 `details`**：
   ```go
   type mcpError struct {
       Code    string         `json:"code"`
       Message string         `json:"message"`
       Details map[string]any `json:"details,omitempty"`
   }
   func mcpFailureWithDetails(code, message string, details map[string]any) error {
       return &mcpError{Code: code, Message: message, Details: details}
   }
   ```
   用于返回 `conflict` 时的 `worldAppId`、`currentLayoutRevision`、以及 `world_install` 分步失败时的 `{ worldAppId, stage }`，方便 CLI 自动恢复。
2. **Handler 内动态额外 Scope 信号**：
   ```go
   type mcpScopeRequiredError struct {
       scopes []string
   }
   func (e *mcpScopeRequiredError) Error() string { return service.ErrMCPScopeDenied.Error() }
   ```
   在 `mcpSpec` 包装器处理 `err` 时，若 `errors.As(err, &scopeErr)`，调用 `mcpScopeToolError(ctx, actor, scopeErr.scopes)`，从而使 OAuth 凭证在调用 `channel_app:admin` / `channel_app:token` 子操作且平台已开放对应 scope 时，自动返回标准 `mcp/www_authenticate` `insufficient_scope` challenge；PAT 凭证保持原 `forbidden` 响应。
3. **写操作审计脱敏**：
   保持 `mcpSpec` 仅从入参提取 `worldId`/`channelId`/`resourceId`（可顺带兼容提取 `worldAppId`/`instanceId`/`templateId` 作为 `resourceId` 兜底日志，严禁记录 `secrets`、`token`、`embedCode` 等敏感或大体积字段）。

### 3.3 新增 ZIP 上传通道（`profile=channel_app`）

遵循现有 MCP 文件上传契约（只允许 multipart HTTP 暂存，不接受 Base64/服务器路径/URL 代下载）：

1. **`service/mcp_upload.go`**：
   - `ErrMCPUploadProfile` 文案更新为允许 `attachment/audio/theater_media/text/channel_app`；
   - `MCPUploadLimits(cfg, "channel_app")` 返回 `(EmbedPackageZipMaxBytes, "channel_app:write", nil)`（即 `32 << 20`，32 MiB）；
   - `MCPValidateUpload` 在 `profile == "channel_app"` 时通过 `mimetype.DetectReader` 校验实际字节魔数，仅接受 `application/zip`（可兼容 `application/x-zip-compressed`），不合法返回 `ErrAudioUnsupportedMime`（在 `api/mcp_upload.go` 映射为 400 `invalid_argument`）。
2. **`api/api_bind.go`**：
   - 在 `HeaderReceived` 对 `api/v1/mcp/uploads` 的 profile 遍历列表加入 `"channel_app"`，并确保 multipart 头部余量至少 `2 << 20`（与 `channelAppUploadRequestLimit = EmbedPackageZipMaxBytes + 2<<20` 对齐，避免 32 MiB ZIP 触发 413）。
3. **`api/mcp_upload.go`**：
   - 更新 `file_upload_info` 的工具描述与 `usage` 说明，以及 `mcpUpload` 中非法 profile 的错误文案；
   - 上传保存走 `else` 原样流式分支（不进图片压缩器），记录 `Note: "mcp-profile:channel_app"`。
4. **`service/mcp_domain.go`**：
   - 新增 `ConsumeMCPChannelAppPackageUpload(ctx context.Context, actorID, uploadID string, consume func(zipPath string) error) error`：
     - 调用 `consumeMCPUpload(ctx, actorID, uploadID, EmbedPackageZipMaxBytes, ...)`；
     - 校验 `att.Note == "mcp-profile:channel_app"` 且 `att.MimeType` 为 ZIP；
     - 将临时本地路径 `path` 传给 `consume(path)`，由原生 `ValidateEmbedPackageZip` 执行完整的条目、路径、manifest v1 与 Goja Worker 编译校验；
     - 失败时释放认领（调用方可修正后丢弃或重试），成功后删除临时附件。

---

## 4. 工具组一：频道应用管理（`channel_app_read` + `channel_app_manage`）

### 4.1 共享 Helper 抽取（避免 REST 与 MCP 逻辑分叉）

1. **`api/channel_iform_template.go`**：从现有 Fiber handler 抽取无 `*fiber.Ctx` 依赖的包内 helper（错误使用已有 `iformMutationError`，与 `createChannelIForm` 风格一致）：
   - `getPlatformIFormTemplateDetail(templateID string) (*model.ChannelIFormTemplateModel, int64, int64, error)`（含频道 iForm 引用数 + `WorldChannelAppModel` 引用数）
   - `createPlatformIFormTemplate(user *model.UserModel, payload *channelIFormTemplateWriteRequest) (*model.ChannelIFormTemplateModel, error)`
   - `updatePlatformIFormTemplate(user *model.UserModel, templateID string, patch map[string]any, payload *channelIFormTemplateWriteRequest) (*model.ChannelIFormTemplateModel, error)`（支持部分字段更新；停用时调用 `service.DisconnectTemplateBackend(templateID)`）
   - `setPlatformIFormTemplateArchived(user *model.UserModel, templateID string, archived bool) (*model.ChannelIFormTemplateModel, error)`（归档时调用 `service.DisconnectTemplateBackend(templateID)`）
   - `deletePlatformIFormTemplate(templateID string) error`（检查 `ChannelIFormModel` 与 `WorldChannelAppModel` 引用，有引用返回 409 conflict；删除后调用 `service.DisconnectTemplateBackend(templateID)`）
   - 原有 REST handler（`AdminChannelIFormTemplateCreate/Update/Archive/Restore/Delete/Get`）改为直接调用上述 helper，保持既有 HTTP 状态码与 JSON 响应完全不变。
2. **`api/channel_iform.go`**：
   - 抽取 `setChannelIFormWorldShare(user *model.UserModel, channelID string, formIDs []string, enabled bool) error`（复用 `collectAffectedChannelsForForms` + `service.SetWorldSharedChannelIForms` + `broadcastIFormSnapshotsForChannels`）。
   - 抽取 `updateChannelAppInstanceDisplay(user *model.UserModel, instanceID string, payload *channelIFormUpdateRequest, body []byte) (*model.ChannelIFormModel, bool, error)`：
     - 通过 `model.ChannelAppInstanceGet(instanceID)` 加载实例；
     - 若 `AppScope == "world"`：校验 `service.IsWorldAdmin(instance.WorldID, user.ID) || pm.CanWithSystemRole(user.ID, pm.PermModAdmin)`；
     - 若 `AppScope == "channel"`：校验 `service.CanManageChannelAppInstances(user.ID, instance.ChannelID) || service.IsWorldAdmin(instance.WorldID, user.ID) || pm.CanWithSystemRole(user.ID, pm.PermModAdmin)`；
     - 调用 `updateChannelIForm(user, instance, instance.ChannelID, payload, body)`（确保 `buildIFormAppInstanceUpdateMap` 与全频道广播复用）。
3. **`api/mcp_embed_tools.go`（增量兼容增强）**：
   - 在 `mcpEmbedSummaryDTO` 末尾增加可选字段 `App *service.ChannelAppView \`json:"app,omitempty"\``，在 `mcpEmbedSummary` 中赋值 `App: item.App`。现有只读调用方完全兼容，且能识别频道中的 Channel App 实例。

### 4.2 工具 `channel_app_read` 详细规格

- **Name**: `channel_app_read`
- **Scopes**: `["channel_app:read"]`
- **Annotations**: `write=false, destructive=false, idempotent=true`
- **入参结构**（使用 `oneOf` 或操作白名单严格拒绝无关字段）：

| `operation` | 必填字段 | 可选字段 | 权限与行为 |
| --- | --- | --- | --- |
| `catalog` | `operation` | `origin` (`""\|"builtin"\|"platform"`), `appPackageOnly` (`bool`), `appId` (`string`), `search`, `page`, `limit` | 调用 `listChannelIFormTemplateCatalog(search, origin, isPlatformAdmin)`；若 `appPackageOnly=true` 仅保留 `AppPackage==true`；若传 `appId` 精确匹配 `item.AppID`。除分页 `templates` 外，返回：<br/>- `capabilities`: `{ frontend: [...], backend: [...] }`（含 ID、说明、是否敏感/写操作）<br/>- `runtimeLimits`: 与 `tools/channel-app --limits` 同构的对象（见下）<br/>- `packageLimits`: `{ zipMaxBytes: 33554432, expandedMaxBytes: 268435456, publicFileMaxBytes: 134217728, manifestMaxBytes: 262144, maxEntries: 4096, embedCodeMaxKB, supportedBuiltins: { three: "0.185.1" } }`<br/>- `permissions`: `{ isPlatformAdmin: bool }` |
| `template_get` | `operation`, `templateRef` | — | 解析 `builtin:<key>` 或 `platform:<id>`：<br/>- `builtin`: 调用 `service.LoadBuiltinChannelIFormManifest`，返回元数据、entry、默认尺寸与 `bridgePolicy`。<br/>- `platform`: 平台管理员返回完整模板字段、`channelReferences`、`worldAppReferences`、若为应用包则返回 `package: { hash, publicHash, appId, version, manifestSummary }` 及 `backendState: { mode, connected }`（经 `service.GetTemplateBackendState`，不含 token）；非管理员仅能查 `Enabled && !Archived` 的模板公开信息（不含源码 `embedCode` 与 `backendState`）。 |
| `world_list` | `operation`, `worldId` | `appId`, `readiness`, `enabled` (`*bool`), `search`, `page`, `limit` | 调用 `service.ListWorldChannelApps(a.User.ID, in.WorldID)`；按可选条件过滤后分页返回 `WorldChannelAppDTO`（非世界管理员自动不含 `config`/`configSchema`/`secretsConfigured`/`externalTokenConfigured`）。 |
| `world_get` | `operation`, `worldId`, (`worldAppId` 或 `appId` 二选一) | `includeInstances` (`bool`) | 若传 `appId` 则先经 `model.WorldChannelAppGetByAppID` 定位 `worldAppId` 再调 `service.GetWorldChannelApp`；`includeInstances=true` 时附带 `instances`（`service.ListChannelAppInstances`）。 |
| `instance_list` | `operation`, `worldId`, (`worldAppId` 或 `channelId` 至少其一) | `worldAppId`, `channelId`, `kind` (`""\|"app_instance"\|"template_embed"\|"web_widget"`), `search`, `page`, `limit` | - 仅传 `worldAppId`：调用 `service.ListChannelAppInstances`，每项附带基于 `mcpPublicOrigins` 生成的 `externalGatewayUrl`（仅当对应世界应用申请了 `external.rest`/`external.ws` 时可一并给出路径参考）。<br/>- 传 `channelId`（须通过 `mcpEmbedChannel` 校验非私聊且有读权限）：调用 `service.ListEffectiveChannelIForms`，按 `kind` 分类（`item.App != nil` → `app_instance`；`item.TemplateRef != ""` → `template_embed`；其余 → `web_widget`），若同时传 `worldAppId` 则按 `item.WorldAppID` 过滤；每项含 `id`（即 `formId`/`instanceId`）、显示属性、`app` 视图及 `theater` 内部链接对象（可直接用于 Workbench `surface: "iform"` 和 Theater iframe）。 |

#### `runtimeLimits` 返回格式（直接兼容 `tools/channel-app --limits`）

从 `utils.NormalizeChannelAppConfig(mcpConfigSnapshot().ChannelApp)` 生成（无敏感配置，纯数值预算）：

```json
{
  "maxSourceBytes": 5242880,
  "sliceBudgetMs": 800,
  "initBudgetMs": 2000,
  "callTimeoutMs": 30000,
  "queueSize": 512,
  "maxPending": 16,
  "maxHostIO": 16,
  "maxTimers": 32,
  "maxSockets": 8,
  "socketQueue": 128,
  "maxPayloadBytes": 131072,
  "maxCallStackSize": 2048,
  "maxLogBytes": 4096
}
```

### 4.3 工具 `channel_app_manage` 详细规格

- **Name**: `channel_app_manage`
- **Scopes**: `["channel_app:write"]`（子操作按需动态检查 `channel_app:admin` / `channel_app:token`）
- **Annotations**: `write=true, destructive=true, idempotent=false`
- **Schema 约束**：使用 `oneOf` 按 `operation` 生成严格分支（参考 `api/mcp_theater_tools.go` 中 `mcpTheaterAssetSchema` 的 `json.Marshal`/`Unmarshal` 深拷贝树模式），并配合 handler 内字段白名单。

#### 组 A：世界级应用治理与完整部署（需世界管理员或平台管理员）

1. **`world_import`**
   - 参数：`worldId`, (`templateRef` ^ `packageUploadId` 互斥必填)
   - 流程：
     - `templateRef`：调用 `service.ImportWorldChannelApp(ctx, actorID, worldID, ChannelAppImportSource{TemplateRef})`；
     - `packageUploadId`：调用 `service.ConsumeMCPChannelAppPackageUpload`，在回调内调用 `service.ImportWorldChannelApp(..., ChannelAppImportSource{ZipPath})`。
   - 冲突处理：`errors.As(err, &conflictErr)`（`*service.ChannelAppConflictError`）→ 返回 `mcpFailureWithDetails("conflict", conflictErr.Error(), map[string]any{"worldAppId": conflictErr.WorldAppID})`。

2. **`world_update_source`**
   - 参数：`worldId`, `worldAppId`, (`templateRef` ^ `packageUploadId` 互斥必填)
   - 流程：调用 `service.UpdateWorldChannelAppSource`（ZIP 走 `ConsumeMCPChannelAppPackageUpload`）→ 成功后调用 `broadcastWorldChannelAppChange`（注意提取不依赖 `*fiber.Ctx` 的广播函数 `broadcastWorldChannelAppChangeByUser(user, worldID, worldAppID)`）。

3. **`world_configure`**
   - 参数：`worldId`, `worldAppId`, `enabled?` (`*bool`), `approvedCapabilities?` (`*[]string`), `capabilityMode?` (`"replace"` 默认 \| `"merge"`), `config?` (`map[string]any`), `secrets?` (`map[string]*string`)
   - 逻辑：
     - 若 `capabilityMode == "merge"` 且提交了 `approvedCapabilities`，先读取当前世界应用已批准列表并与提交列表合并去重（仍交由 `PatchWorldChannelApp` 校验是否属于 manifest 声明能力）；
     - 调用 `service.PatchWorldChannelApp` → 广播受影响频道。

4. **`world_install`（面向 CLI 与世界管理员的一站式完整部署）**
   - 参数：
     - 目标与来源：`worldId`（必填）；`worldAppId`、`templateRef`、`packageUploadId` 三者互斥必填其一；`updateExisting`（`bool`，默认 `false`）
     - 治理与配置：`enabled`（`*bool`，省略默认 `true`）；`approvedCapabilities`（`*[]string`）；`capabilityMode`（`"replace"` 默认 \| `"merge"`）；`approveRequested`（`bool`，默认 `false`；与 `approvedCapabilities` 互斥，仅显式传 `true` 时取新包全部前后端声明能力批准）；`config`（`map[string]any`）；`secrets`（`map[string]*string`）
     - 实例安装：`installScope`（`"" \| "world" \| "channel"`）；`channelId`（`installScope=="channel"` 时必填）；`instanceStrategy`（`"ensure"` 默认 \| `"create"` \| `"none"`，省略 `installScope` 时等同 `"none"`）；`instanceId`（可选，显式指定要复用的已有实例）；`name`、`defaultWidth`、`defaultHeight`、`defaultFloating`
   - 执行步骤与断点容错（关键！）：
     1. **前置权限与参数校验**（在消费 `packageUploadId` 之前完成）：
        - 校验世界管理员权限（`IsWorldAdmin || PermModAdmin`）；
        - 若 `installScope == "channel"`，提前校验 `channelId` 存在、活跃、属于 `worldId` 且非私聊；
        - 若 `approveRequested && approvedCapabilities != nil`，返回 `invalid_argument`。
     2. **Stage `source`（导入或升级代码来源）**：
        - 若传 `worldAppId`：确认存在，`sourceAction = "existing"`；
        - 若传 `templateRef` 或 `packageUploadId`：
          - 先尝试 `ImportWorldChannelApp`；
          - 若命中 `*service.ChannelAppConflictError`：
            - 当 `updateExisting == false`：直接返回 `conflict` + `details: { worldAppId, stage: "source" }`（ZIP 上传在 `ConsumeMCPChannelAppPackageUpload` 回调返回 error 时自动释放认领，调用方可改用 `updateExisting: true` 重试！）；
            - 当 `updateExisting == true`：在同一 `ConsumeMCPChannelAppPackageUpload` 回调内直接调用 `UpdateWorldChannelAppSource(ctx, actorID, worldID, conflict.WorldAppID, source)`，`sourceAction = "updated"`！
          - 若首次导入成功，`sourceAction = "imported"`。
        - **耐久性原则**：Stage `source` 成功后，`ConsumeMCPChannelAppPackageUpload` 回调返回 `nil` 以完成临时上传清理；后续 Stage `configure` 或 Stage `instance` 若出错，不回滚已导入的包，返回错误并在 `details` 中携带 `{ "worldAppId": worldApp.ID, "stage": "configure" | "instance", "sourceAction": sourceAction }`，便于 CLI 直接用 `worldAppId` 续做。
     3. **Stage `configure`（授权、配置与启用）**：
        - 若 `approveRequested == true`：从 `worldApp` 的 `RequestedFrontendCapabilities` + `RequestedBackendCapabilities` 合并去重构造 `approvedCapabilities`；
        - 否则按 `approvedCapabilities` / `capabilityMode` 构造；
        - `enabled` 省略时设为 `true`；
        - 调用 `service.PatchWorldChannelApp`。
     4. **Stage `instance`（按策略创建或确保实例）**：
        - `instanceStrategy == "none"` 或 `installScope == ""`：`instanceAction = "none"`；
        - `instanceStrategy == "ensure"`：调用 `service.ListChannelAppInstances` 查找匹配实例（优先匹配 `instanceId`；否则匹配 `Scope == installScope` 且 `channel` scope 时 `OwnerChannelID == channelId`；若同时提交 `name` 且有多个实例则优先匹配同名）。
          - 找到：若提交了显示字段（`name`/`defaultWidth`/`defaultHeight`/`defaultFloating`），调 `updateChannelAppInstanceDisplay` 更新并返回 `instanceAction = "updated"`，否则 `instanceAction = "reused"`；
          - 未找到：调用 `service.CreateChannelAppInstance`，`instanceAction = "created"`。
        - `instanceStrategy == "create"`：直接调用 `service.CreateChannelAppInstance`，`instanceAction = "created"`。
     5. **广播与响应**：
        - 广播所有受影响频道（世界实例广播全世界活跃频道，频道实例广播目标频道，修改配置/来源广播 `ChannelAppAffectedChannels`）；
        - 生成 `warnings`（例如 `readiness == "needs_config"` 提示缺少哪些必填项 `configMissing`，`readiness == "limited"` 提示 `missingCapabilities`）；
        - 按是否具备 `channel_app:read` 返回完整 `worldApp` + `instance` 或最小写引用。

5. **`world_uninstall`**
   - 参数：`worldId`, `worldAppId`
   - 流程：`service.DeleteWorldChannelApp` → 广播受影响频道 → 返回 `{ success: true, worldId, worldAppId }`。

6. **`world_token_reset`**（**额外要求 `channel_app:token`**）
   - 参数：`worldId`, `worldAppId`
   - 鉴权：先查 `a.Allows("channel_app:token")`（缺则返回 `&mcpScopeRequiredError{scopes: []string{"channel_app:token"}}`），再由 `service.ResetWorldChannelAppToken` 实时校验世界管理员权限。
   - 响应：
     - `worldAppId`, `token`（一次性 `scapp_...` 明文）, `tokenRevision`
     - `externalGateway`: `{ pathTemplate: "<webUrl>/api/v1/channel-apps/<worldAppId>/instances/<instanceId>/external", instances: [{ instanceId, scope, ownerChannelId, baseUrl }] }`（基于 `mcpPublicOrigins` 生成，规则与 `mcpEmbedTheaterURLs` 一致）
     - 若具备 `channel_app:read`，附带 `item: result.Item`（`WorldChannelAppDTO`）。

#### 组 B：应用实例管理

7. **`instance_create`**：`worldId`, `worldAppId`, `scope` (`"world"\|"channel"`), `channelId?`, `name?`, `defaultWidth?`, `defaultHeight?`, `defaultFloating?`。复用 `service.CreateChannelAppInstance` + 广播受影响频道。
8. **`instance_update`**：`worldId`, `instanceId`, `name?`, `defaultWidth?`, `defaultHeight?`, `defaultCollapsed?`, `defaultFloating?`, `allowPopout?`, `orderIndex?`, `mediaOptions?`。校验 `instance.WorldID == worldId`，调用 `updateChannelAppInstanceDisplay`（世界级需世界管理员，频道级需频道 iForm 管理权限或世界管理员）。
9. **`instance_delete`**：`worldId`, `worldAppId`, `instanceId`。复用 `service.DeleteChannelAppInstance` + 广播受影响频道。

#### 组 C：传统网页控件与模板引用嵌入

10. **`widget_save`**：参数对齐 `mcpEmbedSaveInput`（`worldId`, `channelId`, `resourceId?`, `name?`, `url?`, `embedCode?`, `sourceUploadId?`, `defaultWidth?`, `defaultHeight?`, `defaultCollapsed?`, `defaultFloating?`, `allowPopout?`, `orderIndex?`, `mediaOptions?`, `bridgePolicy?`, `templateRef?`, `templateOverrides?`）。复用 `mcpEmbedSave` 逻辑（只写 Key 按 `channel_app:read` 判定是否回显详情）。
11. **`widget_delete`**：`worldId`, `channelId`, `resourceId`。校验 `canManageIForm` 后调用 `deleteChannelIForm`。
12. **`widget_world_share`**：`worldId`, `channelId`, `formIds` (`[]string`), `enabled` (`bool`)。校验频道归属 `worldId` 后调用 `setChannelIFormWorldShare`（内部实时检查世界管理员权限并广播所有受影响频道）。

#### 组 D：平台级模板与共享后端管理（**额外要求 `channel_app:admin` + 实时 `pm.PermModAdmin`**）

所有 Group D 操作入口统一先检：
1. `if !a.Allows("channel_app:admin") { return nil, &mcpScopeRequiredError{scopes: []string{"channel_app:admin"}} }`
2. `if !pm.CanWithSystemRole(a.User.ID, pm.PermModAdmin) { return nil, mcpFailure("forbidden", "没有平台管理权限") }`

13. **`platform_template_create`**
    - 形态一（应用包模板）：传 `packageUploadId`（`profile=channel_app`），可选 `updateExistingByAppId` (`bool`, 默认 `false`), `name?`, `description?`, `defaultWidth?`, `defaultHeight?`, `defaultCollapsed?`, `defaultFloating?`, `allowPopout?`, `enabled?`
      - 当 `updateExistingByAppId == true` 时：在 `ConsumeMCPChannelAppPackageUpload` 中先校验 ZIP 拿到 `manifest.ID`，查询 `ChannelIFormTemplateModel` 中 `package_hash <> '' AND archived = false` 且关联包 `AppID == manifest.ID` 的模板：
        - 命中 0 个：调 `service.CreateChannelIFormTemplateFromPackage` 创建；
        - 命中 1 个：调 `service.SetChannelIFormTemplatePackage` 更新其包（自动刷新所有跟随世界）；
        - 命中 >1 个：返回 `conflict` + `details: { appId, templateIds }`，要求显式传 `templateId` 走 `platform_template_update`。
      - 若同时提交了元信息覆盖（`name`/`description`/`enabled`/尺寸等），随后应用一次字段更新。
    - 形态二（普通模板）：无 `packageUploadId`，传 `name` + (`url` \| `embedCode` \| `sourceUploadId`，`sourceUploadId` 复用 `ConsumeMCPTextUpload` 且与 `embedCode` 互斥) + 可选 `description`/尺寸/`mediaOptions`/`bridgePolicy`/`enabled`，调用 `createPlatformIFormTemplate`。
    - 返回：`templateRef` (`"platform:" + id`), `templateId`, `appId?`, `version?`, `packageHash?`, `action: "created" | "updated"`，具备 `channel_app:read` 时附完整 `item`。

14. **`platform_template_update`**
    - 参数：`templateId`（必填），可选 `packageUploadId`（升级/绑定 ZIP 包，调用 `service.SetChannelIFormTemplatePackage`），以及可选部分更新字段 `name`, `description`, `url`, `embedCode`, `sourceUploadId`, `defaultWidth`, `defaultHeight`, `defaultCollapsed`, `defaultFloating`, `allowPopout`, `mediaOptions`, `bridgePolicy`, `enabled`。
    - 约束：应用包模板不得写入 `url`/`embedCode`（复用 `validateChannelIFormTemplateWrite(payload, hasPackage)`）；停用时自动断开共享后端。

15. **`platform_template_archive`**
    - 参数：`templateId`, `archived` (`bool`)
    - 调用 `setPlatformIFormTemplateArchived`（归档时断开共享后端）。

16. **`platform_template_delete`**
    - 参数：`templateId`
    - 调用 `deletePlatformIFormTemplate`（存在频道或世界应用引用时返回 `conflict` 与具体引用数）。

17. **`platform_template_backend_set`**（**同时要求 `channel_app:admin` + `channel_app:token` + 实时 `pm.PermModAdmin`**）
    - 参数：`templateId`, `mode` (`"reverse" \| "outbound"`)
    - 鉴权：缺失任一 scope 时把缺失集合统一传入 `&mcpScopeRequiredError{scopes: missing}`（稳定排序去重），再校验 `pm.PermModAdmin`。
    - 调用 `service.SetTemplateBackendMode(templateID, a.User.ID, mode)`。
    - 返回：
      - `templateId`, `templateRef: "platform:" + templateId`, `mode`, `connected`
      - 当 `mode == "reverse"`：`token`（一次性 `scrb_...` 明文）、`reverseWsPath`（`<webUrl>/api/v1/channel-apps/templates/<templateId>/backend/ws`）、`reverseWsUrl`（基于 `mcpPublicOrigins` 将 `http/https` 转为 `ws/wss` 拼出完整地址）
      - 当 `mode == "outbound"`：不返回 `token`（原 token 已撤销且连接已断开）。

### 4.4 `channel_app` 错误映射约定

在 `api/mcp_channel_app_tools.go` 中集中映射：

| Service / Helper 错误 | MCP `code` | 附加 `details` |
| --- | --- | --- |
| `*service.ChannelAppConflictError` | `conflict` | `{"worldAppId": err.WorldAppID}` |
| `service.ErrChannelAppConflict`, `service.ErrChannelAppTokenChanged`, `service.ErrChannelAppDisabled` | `conflict` | — |
| `*service.ChannelAppInvalidError`, `*service.EmbedPackageError`, `service.ErrChannelAppInvalid` | `invalid_argument` | — |
| `service.ErrChannelAppPermission` | `forbidden` | — |
| `service.ErrChannelAppNotFound`, `service.ErrChannelIFormTemplateMissing` | `not_found` | — |
| `*iformMutationError` | 复用 `mcpEmbedMutationError`（额外将 409 映射为 `conflict`） | — |

---

## 5. 工具组二：频道布局模式（`workbench_read` + `workbench_edit`）

### 5.1 Service 层新增布局增量 Patch 与导入导出引擎（`service/channel_workbench_patch.go`）

将前端 [ui/src/features/channel-workbench/layout.ts](file:///E:/Code/go/sealchat/ui/src/features/channel-workbench/layout.ts) 与 [transfer.ts](file:///E:/Code/go/sealchat/ui/src/features/channel-workbench/transfer.ts) 的纯函数语义收敛到 Go Service 层（独立于 MCP/Fiber，可直接单测），作为布局增量编辑的权威实现：

1. **增量 Step 类型（`ChannelWorkbenchPatchStep`，最多 64 步）**：
   - `grid.update`：`columns?` (`12|24`), `rows?` (`4..60`), `gap?` (`0..32`)
     - 改 `columns` 时按 `ratio = newCols / oldCols` 等比缩放所有面板 `x`/`w` 并 clamp，若桌面面板重叠则自动调用 `autoArrange`；
     - 改 `rows` 时不得小于桌面面板占用最低行，仅手机面板 `rect` 自动 clamp 回新网格内。
   - `settings.update`：`mobileMode?`, `panelStyle?`, `minimalActionsPlacement?`, `accent?`（均用 `*string`，`""` 清除）
   - `panel.add`：`id?`（省略自动生成不冲突 `p-xxxx`）, `title?`, `rect?`（`*ChannelWorkbenchRect`，省略时按来源类型默认尺寸 `chat: 6×6` / `theater: 12×7` / 其他 `8×6` 等比适配 12/24 列，调用首次适配 `findFreeRect`；放不下先尝试减半宽高，再在 `maxRows=60` 内按需扩行；`devices=="mobile"` 时不占桌面网格直接 clamp）, `source`（必填）, `hiddenByDefault?`, `chrome?`（省略默认 `"minimal"`，与前端新建面板一致）, `devices?`, `mobileSize?`
   - `panel.update`：`panelId`（必填）, `title?`, `rect?`, `source?`, `hiddenByDefault?`, `chrome?`, `devices?`, `mobileSize?`
     - 若 `devices` 从 `"mobile"` 切回 `""`/`"both"`/`"desktop"` 且原 `rect` 与桌面面板冲突（且本次未提供无冲突 `rect`），自动找空位/按需扩行，仍放不下返回 `ChannelWorkbenchValidationError`；
     - 仅修改提交的指针字段，不清空省略字段。
   - `panel.remove`：`panelId`（不存在则报错，避免静默忽略拼写错误）
   - `panel.reorder`：`panelIds` (`[]string`) — 必须与当前全部面板 ID 一一对应（无遗漏、无重复、无未知 ID），只改数组顺序（手机端标签/堆叠顺序），不改桌面 `rect`。
   - `layout.auto_arrange`：按桌面阅读顺序（`y` 升序、`x` 升序）对占用桌面网格的面板无重叠首次适配重排，必要时在 60 行内扩行；保留数组顺序与仅手机面板。
   - `layout.sort_mobile_by_desktop`：按桌面阅读顺序重排桌面面板在数组中的顺序，仅手机面板保持原槽位。
2. **原子提交函数**：
   - `ChannelWorkbenchPatchLayout(channelID, userID string, baseRevision uint64, steps []ChannelWorkbenchPatchStep, dryRun bool) (ChannelWorkbenchLayout, uint64, error)`
   - 读取当前记录（若无记录则 `currentRevision = 0`、基准布局为 `DefaultChannelWorkbenchLayout()`）；
   - 先核对 `currentRevision == baseRevision`（不等直接返回 `ErrChannelWorkbenchConflict`，避免误导性校验错误）；
   - 在内存中依次执行 `steps`（失败返回带 `stepIndex` 的 `ChannelWorkbenchValidationError`），随后整体经 `normalizeChannelWorkbenchLayout` 终验；
   - `dryRun == true` 时直接返回计算后的规范布局与 `baseRevision`，不写库；
   - `dryRun == false` 时调用 `model.ChannelWorkbenchLayoutCompareAndSet` 单次 CAS 落库，返回规范布局与 `baseRevision + 1`。
3. **导出与文档导入绑定函数**：
   - `ChannelWorkbenchTransferDocument`：与前端 `transfer.ts` 完全同构（`kind: "sealchat.workbench"`, `version: 1`, `exportType: "template" | "design"`, `exportedAt`, `name?`, `source?`, `layout`）；
   - `BuildChannelWorkbenchExport(view *ChannelWorkbenchView, exportType, name, channelName string)`：`template` 模式剥离 `channelId`/`label` 及非 `clue-board` 的 `resourceId`；
   - `ChannelWorkbenchApplyDocument(channelID, userID string, baseRevision uint64, doc ChannelWorkbenchTransferDocument, bindings map[string]ChannelWorkbenchPanelBinding, dryRun bool)`：
     - 校验 `kind == "sealchat.workbench"` 且 `version == 1`；
     - `bindings` 允许按 `panelId` 覆盖 `resourceId` / `channelId` / `label` / `url` / `title`（方便 CLI 将模板里的占位面板一次绑定到刚创建的 `instanceId` / `noteId` / `clueId`）；
     - 严格经 `normalizeChannelWorkbenchLayout` 校验后 CAS 落库（或 `dryRun` 返回预览）。

### 5.2 工具 `workbench_read` 详细规格

- **Name**: `workbench_read`
- **Scopes**: `["workbench:read"]`
- **Annotations**: `write=false, destructive=false, idempotent=true`

| `operation` | 必填字段 | 可选字段 | 行为 |
| --- | --- | --- | --- |
| `get`（省略默认） | `worldId`, `channelId` | — | 校验非私聊且归属 `worldId` 后调用 `service.ChannelWorkbenchGetView(channelID, a.User.ID)`，返回完整 `ChannelWorkbenchView` + `contentTrust: "untrusted_user_generated"`。 |
| `catalog` | `operation` | — | 纯静态协议目录（不读取任何其他业务模块私有数据，零越权风险）：<br/>- `limits`（`version: 1`, `columns: [12,24]`, `rows: [4,60]`, `gap: [0,32]`, `maxPanels: 48`, `maxLayoutBytes: 262144`, `panelIdPattern`）<br/>- `enums`（`displayModes`, `sourceTypes`, `surfaceTypes`, `mobileModes`, `panelStyles`, `minimalActionsPlacements`, `chromes`, `devices`, `mobileSizes`, `webDisplays`, `presentationActions`）<br/>- `resourceIdHints`（说明 `iform`/`note`/`clue`/`clue-board`/`character` 的 `resourceId` 约定与来源工具）<br/>- `presets`（与前端 `WORKBENCH_PRESETS` 一致的 `character-wall`、`map-chat`、`blank` 三套模板文档）。 |
| `export` | `operation`, `worldId`, `channelId` | `exportType` (`"template"` 默认 \| `"design"`), `name` | 调用 `ChannelWorkbenchGetView`（非管理者只能导出对其可见的面板，不泄露隐藏面板），构造并返回 `sealchat.workbench` v1 文档。 |

### 5.3 工具 `workbench_edit` 详细规格

- **Name**: `workbench_edit`
- **Scopes**: `["workbench:write"]`
- **Annotations**: `write=true, destructive=true, idempotent=false`
- **工具描述建议**：明确提示「首次启用布局频道建议先用 `save_layout` / `patch_layout` / `apply_document` 保存布局，再调用 `set_mode(displayMode="workbench")`，避免成员短暂看到空白工作台」。

| `operation` | 参数 | 权限、CAS 与广播 |
| --- | --- | --- |
| `set_mode` | `worldId`, `channelId`, `displayMode` (`"" \| "chat" \| "workbench"`) | 校验频道归属 `worldId`；记录原 `DisplayMode`，调用 `service.ChannelWorkbenchSetDisplayMode`；值变化时调用 `broadcastChannelTreeInvalidated(a.User, ch, "display-mode")`；返回 `{ worldId, channelId, displayMode, changed }`。 |
| `save_layout` | `worldId`, `channelId`, `expectedRevision` (`uint64`), `layout` (`json.RawMessage`), `dryRun?` | `dryRun=true` 时校验管理权限 + `ParseChannelWorkbenchLayout` + 检查 `expectedRevision`（不写库）；正常模式调用 `service.ChannelWorkbenchSaveLayout`，成功调用 `broadcastChannelWorkbenchUpdated(a.User, channelID, revision, 0, "layout")`。冲突返回 `code: "conflict"` + `details: { currentLayoutRevision }`。 |
| `patch_layout` | `worldId`, `channelId`, `expectedRevision` (`uint64`), `steps` (`[]ChannelWorkbenchPatchStep`, 1–64), `dryRun?` | 调用 `service.ChannelWorkbenchPatchLayout`；非 `dryRun` 成功后调用 `broadcastChannelWorkbenchUpdated(a.User, channelID, revision, 0, "layout")`。冲突返回 `code: "conflict"` + `details: { currentLayoutRevision }`；步骤错误返回 `invalid_argument` + `details: { stepIndex }`。 |
| `apply_document` | `worldId`, `channelId`, `expectedRevision` (`uint64`), `document`, `bindings?`, `dryRun?` | 调用 `service.ChannelWorkbenchApplyDocument`；非 `dryRun` 成功后调用 `broadcastChannelWorkbenchUpdated(a.User, channelID, revision, 0, "layout")`。 |
| `presentation` | `worldId`, `channelId`, `action` (`"visibility"\|"spotlight"\|"clear-spotlight"\|"reset"`), `panelId?`, `visibility?` (`"shown"\|"hidden"\|"default"`), `reveal?` (`bool`) | 调用 `service.ChannelWorkbenchApplyPresentation` → `broadcastChannelWorkbenchUpdated(a.User, channelID, 0, revision, "presentation")`；返回 `{ worldId, channelId, presentationRevision }`（若具备 `workbench:read` 附带最新 `presentation`）。 |

> 只写 Key 保护：`save_layout` / `patch_layout` / `apply_document` 在具备 `workbench:read` 时返回完整 `ChannelWorkbenchView`（`dryRun` 时返回预览 `layout` 与 `valid: true`）；仅有 `workbench:write` 时返回 `{ worldId, channelId, layoutRevision, dryRun }` 最小写引用。

---

## 6. 建议实施顺序与文件清单

按依赖自底向上分 4 个连贯步骤（可在同一分支/任务中一气呵成）：

### Step 1：配置、Scope、上传通道与通用错误处理
1. 修改 `utils/config_mcp.go`（`MCPConfig`、`MCPScopeCatalog`、`NormalizeMCPConfig`、`ValidateMCPConfig`、`AllowedScopes`）
2. 修改 `config.yaml.example`
3. 修改 `ui/src/api/mcp.ts` 与 `ui/src/views/admin/AdminMCPSettings.vue`
4. 修改 `service/mcp_upload.go`、`service/mcp_domain.go`、`api/mcp_upload.go`、`api/api_bind.go`（`profile=channel_app` 32 MiB ZIP 上传与一次性消费）
5. 修改 `api/mcp_handler.go`（`mcpError.Details`、`mcpScopeRequiredError`、`mcp_write` 审计日志字段提取）

### Step 2：频道应用 MCP 工具（工具组一）
1. 修改 `api/channel_iform_template.go`（抽取平台模板 CRUD 共享 helper，REST handler 透传调用）
2. 修改 `api/channel_iform.go`（抽取 `setChannelIFormWorldShare` 与 `updateChannelAppInstanceDisplay`）
3. 修改 `api/channel_app.go`（抽取无 `*fiber.Ctx` 依赖的 `broadcastChannelAppChannelsByUser` / `broadcastWorldChannelAppChangeByUser`）
4. 修改 `api/mcp_embed_tools.go`（`mcpEmbedSummaryDTO` 增量附加 `App *service.ChannelAppView`，提取 `mcpBuildPublicURLs` 供 `externalGateway` 与 `reverseWsUrl` 复用）
5. 新建 `api/mcp_channel_app_tools.go`（实现 `channel_app_read` 与 `channel_app_manage`）
6. 修改 `api/mcp_tools.go`（在 `mcpToolRegistry()` 注册 `mcpChannelAppTools()`）

### Step 3：布局模式 MCP 工具（工具组二）
1. 新建 `service/channel_workbench_patch.go`（纯函数网格操作、`ChannelWorkbenchPatchLayout`、`BuildChannelWorkbenchExport`、`ChannelWorkbenchApplyDocument` 与内置 3 套预设）
2. 新建 `api/mcp_workbench_tools.go`（实现 `workbench_read` 与 `workbench_edit`）
3. 修改 `api/mcp_tools.go`（在 `mcpToolRegistry()` 注册 `mcpWorkbenchTools()`）

### Step 4：测试与文档
1. 新建 `api/mcp_channel_app_test.go`
2. 新建 `service/channel_workbench_patch_test.go` 与 `api/mcp_workbench_test.go`
3. 更新 `doc/mcp.md`：
   - 更新 Scopes 与工具总表（24 → 30 scopes，43 → 47 tools）；
   - 更新文件上传表（增加 `channel_app` profile）；
   - 补充「本地打包 → MCP 推送部署世界应用 / 平台模板 / 签发 Token → 编排布局频道」完整示例。

---

## 7. 验收测试矩阵与验证命令

### 7.1 必测用例

**频道应用（`api/mcp_channel_app_test.go`）**
- 权限矩阵：普通世界成员（只读 `world_list`/`instance_list`，写操作全部 `forbidden`）、频道 iForm 管理者（可安装/改/删频道实例与网页控件，不能导入/配置/删世界应用或世界级实例）、世界管理员（可导入/升级/授权配置/完整安装/世界级实例/签发 `scapp_`，不能操作平台模板）、平台管理员（有 `channel_app:admin` 才能管理平台模板；无 `channel_app:admin` 即使有 `PermModAdmin` 也拒绝，OAuth 发 `insufficient_scope`）。
- 上传与导入：`profile=channel_app` 拒绝非 ZIP 文件与超 32 MiB 文件；合法 ZIP 导入后临时附件被清理且不可重放；同 `manifest.id` 重复导入返回 `conflict` + `details.worldAppId`。
- `world_install` 幂等与断点：首次安装创建世界应用+授权+实例；二次带 `updateExisting: true` + `instanceStrategy: "ensure"` 升级代码且复用实例（不产生重复实例、保留旧 config/secrets）；模拟配置校验失败时 ZIP 已消费且错误 `details` 返回 `worldAppId` 与 `stage: "configure"`。
- 安全红线：任何读取或写入响应绝不回显 `secrets` 明文；无 `channel_app:token` 拒绝 `world_token_reset` 与 `platform_template_backend_set`（OAuth 发 `insufficient_scope`）；有权限时签发 `scapp_` / `scrb_` 并返回正确 `externalGateway` / `reverseWsUrl`；只写 Key 不回显旧配置和源码。
- 兼容回归：`embed_read` 返回应用实例时附带 `app` 摘要，既有 `api/mcp_embed_test.go` 全部通过。

**布局模式（`service/channel_workbench_patch_test.go` + `api/mcp_workbench_test.go`）**
- 网格引擎纯函数：`panel.add` 自动找空位与按需扩行、`grid.update` 12↔24 缩放与自动防重叠、`devices` 从 `mobile` 切回 `desktop` 冲突自动迁位、`panel.reorder` 非法/缺失 ID 报错、`layout.auto_arrange`、`layout.sort_mobile_by_desktop`、任意步骤失败整体不落库。
- CAS 与并发：`save_layout` / `patch_layout` / `apply_document` 版本不匹配返回 `conflict` + `details.currentLayoutRevision`；`dryRun: true` 不递增 revision 也不写库。
- 权限与可见性：私聊频道返回 `invalid_argument`；非管理者 `get` 与 `export` 均过滤隐藏面板且不泄露 `visibility` 覆写表；`set_mode` 切换并验证 `displayMode`；`presentation` 覆盖 `visibility`、`spotlight`（隐藏面板未带 `reveal: true` 拒绝，带 `reveal: true` 同时揭示）、`clear-spotlight`、`reset`。
- 联动场景：先用 `channel_app_manage(world_install)` 部署应用拿到 `instanceId`，再用 `workbench_edit(apply_document)` 经 `bindings` 绑定到 `surface: "iform"` 并 `set_mode("workbench")`，随后 `workbench_read(get)` 验证完整落库。

### 7.2 必跑验证命令

```bash
# 后端定向与全量测试
go test -v ./utils -run TestMCP
go test -v ./service -run "TestChannelWorkbench|TestMCP"
go test -v ./api -run "TestMCP"
go test ./...

# 前端类型检查与构建（不跑，内存不足）
cd ui
npm run type-check
npm run build
```
