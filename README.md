# `@sealchat/cli`

SealChat 开发者工具链、频道应用（Channel App）开发框架、发现式（Progressive Disclosure）开发文档与 Agent Skills，以及本地 **SealChat MCP CLI 封装**。

无需将 47+ 个 MCP 工具塞进 AI Agent 上下文，也无需拉取 SealChat 主仓与 Go 环境——只需 Node.js ≥ 20 和一个 SealChat Personal API Key（`sc_mcp_...`），即可通过 `npx @sealchat/cli` 完成 **工作区初始化 → 应用创建 → 本地测试 → 打包 → MCP 一键部署 → 布局频道编排** 的全流程开发与 AI 自动化操作。

## 快速开始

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
| `app` | 频道应用全生命周期与一键部署 | `create` / `validate` / `dev` / `test` / `build` / `pack` / `sync-limits` / `deploy` / `publish-template` |
| `mcp` | 全量 47+ MCP 工具 CLI 封装与文件上传 | `mcp tools` / `mcp schema <tool> --op <op>` / `mcp call <tool>` / `mcp upload <file> --upload-profile channel_app` |
| `workbench` | 布局频道网格编辑、预设应用与演示控制 | `get` / `catalog` / `export` / `patch` / `apply` / `mode` / `present` |
| `docs` | 发现式文档与 Agent Skills 增量检索 | `docs index` / `docs search <关键词>` / `docs read <id> --section "<标题>"` / `docs skills` |
| `worlds` / `channels` | 快速查询世界与频道 ID | `sealchat worlds` / `sealchat channels --world <W>` |

所有数据与操作命令均支持 `--json` 输出稳定 JSON 与退出码，专为 AI Coding Agent 自动化工作流设计。

## 发现式文档与 AI 友好架构

- **Tier 0 路由入口**：根目录与初始化工作区均提供精简的 [AGENTS.md](./AGENTS.md) 与 [CLAUDE.md](./CLAUDE.md)，引导 Agent 按任务路由，绝不一次性塞入数百 KB 文档。
- **Tier 1 领域技能**：内置 5 套标准 `SKILL.md` 技能包（`sealchat-channel-app`、`sealchat-mcp-cli`、`sealchat-theater-room`、`sealchat-ui-theme-design`、`log-layout-style-designer`）。
- **Tier 2 按需切片参考**：18 份上游开发文档镜像位于 `docs/upstream/`，配 `docs/catalog.json` 索引，支持通过 `sealchat docs read <id> --section "<标题>"` 仅拉取所需章节。

## 从上游 SealChat 同步更新

```bash
# 从同级本地仓库 ../sealchat 同步最新 SDK、Runtime、模板、文档与 Skills
npm run sync:upstream

# 或从 GitHub 拉取指定分支/标签
node scripts/sync-from-sealchat.mjs --github sealdice/sealchat --ref main
```

同步清单与文件校验锁记录在 `sync-manifest.json` 和 `sync-lock.json` 中。

## 本地开发与构建

```bash
npm install
npm run build        # 预构建 dist/dev-host 与 dist/cli
npm run type-check   # TypeScript 严格检查
npm test             # 全量自动化测试（CLI / App 生命周期 / Mock MCP / Workbench）
```
