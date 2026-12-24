# SealChat 开发者文档索引（发现式导航）

本索引仅用于**按需定位**目标文档与章节，请勿一次性读取 `docs/upstream/` 全部内容。

推荐使用 CLI 增量检索：

```bash
sealchat docs index                      # 列出全部开发文档（一行摘要）
sealchat docs search <关键词>             # 按标题/标签/章节标题检索
sealchat docs read <docId>               # 只看大纲（L行号 + 标题）
sealchat docs read <docId> --section "标题"  # 只读取单个章节
sealchat docs skills                     # 列出全部内置 Agent Skills
```

## 分类速查

### 1. 频道应用（Channel App）
- `channel-app-readme`：本地 CLI 源码联调、热更新、受管附件、打包、后台预算、外部网关与反向连接
- `channel-app-framework`：Manifest v1、SDK、Goja 执行器、存储与 Three.js 复用完整工程规范
- `channel-app-interop`：同世界跨应用调用、实例解析、授权、存储 CAS、事件、绑定及多应用联调
- `channel-app-release-guide`：GitHub Actions 自动发布（`sealchat-app.json`）、URL 安装、镜像加速与内置更新回滚指南
- 对应技能：`skills/sealchat-channel-app/SKILL.md`

### 2. MCP 与自动化
- `mcp`：平台 MCP 接入、47 工具 / 30 Scopes 权限表、multipart 上传与 CLI 部署闭环
- `mcp-channel-app-workbench`：`channel_app_read/manage` 与 `workbench_read/edit` 详细参数与错误码
- `agent-crawl-guide`：只读 `agt_` Agent 爬取协议
- 对应技能：`skills/sealchat-mcp-cli/SKILL.md`

### 3. 布局频道（Workbench）与小剧场（Theater）
- `channel-workbench`：布局频道数据模型、网格面板与展示控制
- `theater-mcp`：World Theater MCP 读写、场景编排、截图与嵌入事件绑定
- `theater-dialog-module`：小剧场对话框、立绘与演出资源规范
- 对应技能：`skills/sealchat-theater-room/SKILL.md`

### 4. 嵌入、角色卡与主题样式
- `channel-embed-api`：Channel Embed API（受控 iForm iframe）
- `character-sheet-template`：人物卡模板开发指南
- `ui-customization-package`：UI 自定义包（世界皮肤/平台换肤）→ `skills/sealchat-ui-theme-design/SKILL.md`
- `log-layout-style`：LOG 排版样式包 → `skills/log-layout-style-designer/SKILL.md`
- `chat-skin`：聊天装扮（Chat Skin）
- `text-effect`：文字特效模板（正文选段与演出大字）→ `skills/sealchat-text-effect/SKILL.md`

### 5. 外部系统集成
- `sealchat-connect`：独立网站复用 SealChat 登录态
- `sealchat-bridge-api`：外部宿主页面嵌入频道并读取角色/消息流
- `sealchat-webhook-api`：Webhook Change Feed 与外部写入
- `bot-interaction`：前端隐式 BOT Interaction
- `channel-digest-push`：频道未读摘要推送
