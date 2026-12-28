# `@sealchat/cli`

SealChat 开发者工具链、频道应用（Channel App）开发框架、发现式（Progressive Disclosure）开发文档与 Agent Skills，以及本地 **SealChat MCP CLI 封装**。

无需将 47+ 个 MCP 工具塞进 AI Agent 上下文，也无需拉取 SealChat 主仓与 Go 环境——只需 **Node.js v24.15.0（推荐，最低要求 v20.11.0）** 和一个 SealChat Personal API Key（`sc_mcp_...`），即可通过 `npx @sealchat/cli` 完成 **工作区初始化 → 应用创建 → 本地测试 → 打包 → MCP 一键部署 → 布局频道编排** 的全流程开发与 AI 自动化操作。

## 快速开始

本地开发和测试频道应用前，用 `node -v` 确认版本。使用 nvm 时可执行 `nvm use 24.15.0` 切换到推荐版本。

> **Node.js 22 已知问题**：在 v22.23.5 上，CLI 0.1.2 的官方 `backend` 模板运行 `app test` 时会报 `CONTEXT_CHANGED: no active execution`，切换到 v24.15.0 后测试通过。

```bash
# 1. 初始化 AI 友好的开发工作区（生成 AGENTS.md / CLAUDE.md / .agents/skills/ / docs 索引 / .sealchat.json）
npx @sealchat/cli init my-sealchat-workspace
cd my-sealchat-workspace

# 2. 登录并校验 SealChat MCP Token / Personal API Key（安全保存在 ~/.sealchat/credentials.json，不进 Git）
npx @sealchat/cli auth login --url https://your-sealchat.example --token sc_mcp_xxx.yyy
# 或在脚本/CI 中通过 stdin / 环境变量传入（同时兼容 --key* 与 SEALCHAT_MCP_KEY）：
# echo "$SEALCHAT_TOKEN" | npx @sealchat/cli auth login --url https://your-sealchat.example --token-stdin

# 3. 创建一个带 Goja 后端与自动化用例的频道应用
npx @sealchat/cli app create apps/my-counter --template backend

# 4. 本地无头自动化测试（输出 JSON，适合 AI Agent 无人值守验收）
npx @sealchat/cli app test apps/my-counter --json

# 5. 本地启动 3 客户端隔离 iframe 调试台（带热更新）
npx @sealchat/cli app dev apps/my-counter --port 5180

# 6. 一键打包、multipart 上传、部署到世界/频道，并自动挂载到布局频道
npx @sealchat/cli app deploy apps/my-counter \
  --world <WORLD_ID> \
  --channel <CHANNEL_ID> \
  --scope channel \
  --update \
  --approve-requested \
  --mount-workbench
```

## 核心命令总览

| 命令组 | 用途 | 常用示例 |
| --- | --- | --- |
| `init` | 初始化 AI 友好开发工作区 | `npx @sealchat/cli init my-ws --with-app demo --template backend` |
| `auth` | 管理 MCP 凭据与多环境 Profile | `sealchat auth login --url ... --token ...` / `sealchat auth status --json` |
| `app` | 频道应用全生命周期、一键部署与 GitHub 发布 | `create` / `validate` / `dev` / `test` / `build` / `pack` / `init-release` / `release-manifest` / `sync-limits` / `deploy` / `publish-template` |
| `mcp` | 全量 47+ MCP 工具 CLI 封装与文件上传 | `mcp tools` / `mcp schema <tool> --op <op>` / `mcp call <tool>` / `mcp upload <file> --upload-profile channel_app` |
| `workbench` | 布局频道网格编辑、预设应用与演示控制 | `get` / `catalog` / `export` / `patch` / `apply` / `mode` / `present` |
| `docs` | 发现式文档与 Agent Skills 增量检索 | `docs index` / `docs search <关键词>` / `docs read <id> --section "<标题>"` / `docs skills` |
| `worlds` / `channels` | 快速查询世界与频道 ID | `sealchat worlds` / `sealchat channels --world <W>` |

所有数据与操作命令均支持 `--json` 输出稳定 JSON 与退出码，专为 AI Coding Agent 自动化工作流设计。

## 同世界跨应用联调

在 CLI 源码仓库构建后运行 `node dist/cli/bin.mjs app dev examples/interop --workspace`，或运行 `node dist/cli/bin.mjs app test examples/interop --workspace --json`。示例包含战斗、角色和背包应用，两个频道、两个角色实例和三名用户。工作区使用 `dev/scenario.json`，各应用的 `manifest` 相对于工作区根目录。

线上从 `sealchat app list --interop --world W` 开始。多实例必须显式选择；存储键使用位置参数。详见[跨应用协议](docs/upstream/channel-app-interop.md)。

## Dev Host 设备预览

客户端默认纵向排列，可切换双列、三列或自动排列。响应式模式沿用跟随窗口的缩放行为；手机、平板和桌面模式按 CSS 像素固定 iframe 宽高，预览缩放不改变应用看到的分辨率。可选设备、输入尺寸、锁定比例、旋转、拖动边缘或通过断点菜单切换宽度。星标收藏当前尺寸，各客户端共用收藏列表。

布局和每个客户端的模式设置保存在当前站点的浏览器存储中。最大化保持原会话；弹出窗口会新建会话并继承打开时的视口设置，之后可独立调整。设备名称仅代表参考视口，不模拟 UA、DPR、触摸或系统键盘。

## 多人应用的后端权限与事件

开发世界共享的应用时，先区分三个问题：应用获准调用哪些能力、当前用户能做什么、哪些连接应收到通知。

- `sealchat.capabilities.list()` 只列出后端已声明且获批的能力。获准 `permissions.read` 后，前台 RPC 可从 `ctx.executionUser` 判断世界和频道管理权；不要信任前端传来的角色。
- 获准 `members.read` 后，前台 RPC 可用 `sealchat.members.listOnline()` 查询当前频道的在线成员。在线名单不是授权依据。
- 获准 `events.publish` 后，`publishChannel` 只通知当前频道，`publishTo` 只通知该频道的指定用户，`publish` 仍按实例广播。接收端需获准 `events.subscribe` 并订阅对应主题。

本地场景支持 `worlds[].channels[].managers`。用两个频道验证权限变化与通知范围后，还需核实目标服务器的接口支持和实际授权。查看[后端身份与定向事件示例](./docs/upstream/channel-app-dev-tools.md#后端身份与定向事件)：

```bash
sealchat docs read channel-app-readme --section "后端身份与定向事件"
```

## 实时协作

`realtime` 模板用同频道的进度条演示预览合帧、可靠提交、版本冲突和跨频道隔离。需要支持这些能力的 SealChat 服务端及对应授权。用 `realtime.send` 传临时预览，用 `state.get` 读公开状态；两者也可作为 `dev/test-cases.json` 的 `action`，分别传 `topic`、`payload` 及可选 `key`，或传状态 `key`。只有后端能修改和刷盘，未刷盘的热状态不保证恢复。

```sh
sealchat app create apps/progress --template realtime
sealchat app test apps/progress --json
sealchat docs read channel-app-readme --section "实时协作与频道热状态"
```

## 发布频道应用（GitHub Releases + 自动更新）

SealChat 支持类似 FVTT MOD 的远程清单分发。为应用生成 GitHub Actions 发布工作流：

```bash
# 新建应用时附带工作流，或为已有项目生成
npx @sealchat/cli app create my-app --template backend --with-github-release
npx @sealchat/cli app init-release .
```

在 GitHub 发布 Release（如标签 `v1.0.0`）后，Actions 会自动完成校验、测试、确定性打包，并上传 `<appId>-1.0.0.zip` 与 `sealchat-app.json`。用户在 SealChat 中粘贴永久链接 `https://github.com/<owner>/<repo>/releases/latest/download/sealchat-app.json` 即可安装并自动接收更新提示与一键升级。详见 `sealchat docs read channel-app-release-guide`。

## 发现式文档与 AI 友好架构

- **Tier 0 路由入口**：根目录与初始化工作区均提供精简的 [AGENTS.md](./AGENTS.md) 与 [CLAUDE.md](./CLAUDE.md)，引导 Agent 按任务路由，绝不一次性塞入数百 KB 文档。
- **Tier 1 领域技能**：内置 6 套标准 `SKILL.md` 技能包（`sealchat-channel-app`、`sealchat-mcp-cli`、`sealchat-theater-room`、`sealchat-ui-theme-design`、`log-layout-style-designer`、`sealchat-text-effect`）。
- **Tier 2 按需切片参考**：上游开发文档镜像位于 `docs/upstream/`，配 `docs/catalog.json` 索引。例如 `sealchat docs read text-effect --section "CSS 规则"` 只读取文字特效指南的 CSS 章节。

## 从上游 SealChat 同步更新

```bash
# 默认从 ../.. 同步协作脚本、文档与 Skills；其他布局传 -- --source <目录>
npm run sync:upstream

# 或从 GitHub 拉取指定分支/标签
node scripts/sync-from-sealchat.mjs --github sealdice/sealchat --ref main
```

同步清单与文件校验锁记录在 `sync-manifest.json` 和 `sync-lock.json` 中。

## 已创建项目如何更新 CLI

`init` 和 `app create` 会复制 `sealchat.mjs`。在应用目录运行 `npm run dev`，或在工作区运行 `npm run sealchat -- app dev apps/my-app`。旧项目可从 `templates/workspace/` 引入启动器，将脚本中的 `npx @sealchat/cli` 替换为 `node sealchat.mjs`。

本地开发在受信任的工作区根目录创建 `.sealchat.local.json`（不提交、不跨机器同步）：

```json
{"cli":{"source":"local","path":"../sealchat/tools/sealchat-cli","watch":true}}
```

优先级：`--cli-path <目录>`、`SEALCHAT_CLI_PATH`、从启动器向上到 `.sealchat.json` 之间最近的本机配置、项目安装版本、npm exec。配置内路径相对配置文件，参数和环境变量相对当前目录。指定本地路径失败时不会回退。只在可信源码目录使用本地配置。首次使用需在 CLI 仓库安装匹配当前平台的依赖。

源码模式直接编译 CLI。应用和 Dev Host 通过 Vite 更新；后端 Worker 单独重载。CLI、Runtime、manifest 和场景变动会重启会话，内存状态重置。`watch: false` 关闭工具链监听，使用已构建的 Dev Host。发布前在 SealChat 根目录执行 `npm --prefix ui run sdk:sync`，再执行 `npm run test:parity`（CLI 目录），验证 SDK 快照、Goja 和协议。

需要明确使用当前最新正式版时，运行：

```bash
npx --yes --prefer-online @sealchat/cli@latest --version
npx --yes --prefer-online @sealchat/cli@latest app dev apps/my-app
```

需要可复现构建时，将命令中的 `@latest` 换成明确版本（例如 `@0.1.0`）。CLI 升级不会自动改写已生成的应用源码、`.agents/skills/` 或已复制的文档；这些文件是创建时的快照。`init --force` 会覆盖工作区文件，应先备份并检查差异。

## 发布到 npm

发布目标为公开包 [`@sealchat/cli`](https://www.npmjs.com/package/@sealchat/cli)。[发布工作流](.github/workflows/publish.yml) 在 GitHub Release 发布（`published`）时运行；仅推送 commit 或 tag 不会发布 npm。

1. 首次发布前，在仓库 Actions secrets 中配置 `NPM_TOKEN`：使用具备 `@sealchat` 组织包发布权限、允许绕过 2FA 的 npm granular access token。
2. 在 GitHub 创建并发布 Release，标签采用 `v0.1.0`、`v0.1.1` 等 SemVer 格式。标签必须指向包含发布工作流的提交。
3. Actions 从标签自动设置 `package.json` 和 `package-lock.json` 的版本，安装锁定依赖，完成构建、类型检查和测试后发布，并生成 provenance。构建先于 `npm publish`，确保 npm 校验包信息时 CLI 入口已经存在；发布时用 `--ignore-scripts` 避免重复构建。版本仅更新于发布任务的工作目录，不会向 `main` 回写版本提交。
4. 正式版发布到 npm `latest`；带预发布后缀（如 `v0.2.0-beta.1`）或标记为 GitHub prerelease 的版本发布到 `next`，不会替换 `latest`。已发布的 npm 版本不可重复发布，下一次 Release 应使用新版本。

首次发布后，也可在 npm 包 Settings → Trusted publishing 配置 GitHub Actions：owner 为 `kagangtuya-star`，repository 为 `sealchat-cli`，workflow filename 为 `publish.yml`，不填写 environment，并允许直接 `npm publish`。配置完成后可删除 `NPM_TOKEN` secret；工作流已授予 OIDC 所需的 `id-token: write` 权限，并使用支持 trusted publishing 的 Node.js 24 / npm 11。

## 本地开发与构建

```bash
npm install
npm run build        # 预构建 dist/dev-host 与 dist/cli
npm run type-check   # TypeScript 严格检查
npm test             # 全量自动化测试（CLI / App 生命周期 / Mock MCP / Workbench）
```
