# External sync 示例

外部系统（机器人、脚本、浏览器看板）持**世界应用 token**，通过 SealChat 外部网关读写应用实例的一份状态文档。频道里的前端页面只读展示，状态变化通过应用存储同步到所有打开它的用户。

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 后台申请 `storage.*`、`external.rest`、`external.ws`。`messages.send` 只用于演示：即使世界批准了它，外部执行也没有用户身份，调用会得到 `USER_CONTEXT_REQUIRED`。 |
| `backend/worker.js` | `GET/PUT /status` 两个 REST 入口和 `/live` WebSocket 入口。写入使用 revision CAS，并广播给所有在线连接。 |
| `src/main.ts` | 频道内的只读视图。 |
| `clients/node-client.mjs` | Node 22+，REST 与 WebSocket 都使用 `Authorization: Bearer`。 |
| `clients/python_client.py` | Python 3.8+，只用标准库；WebSocket 握手同样带 `Authorization`。 |
| `clients/browser-client.mjs` / `.html` | 浏览器不能给 WebSocket 设置 header，连接后 5 秒内发送首帧 `{"type":"auth","token":"…"}`。 |

## 部署到 SealChat

1. 在仓库根目录打包：`node tools/channel-app/scripts/channel-app.mjs pack tools/channel-app/examples/external-sync`。
2. 世界管理员在 **世界详情 → 频道应用** 导入 ZIP，批准能力并启用，点 **安装为世界实例**。
3. 在“外部接入 token”中点 **生成 token**。明文只显示一次；遗失后只能重置，重置会让旧 token 和已连接的外部 WebSocket 立即失效。
4. 实例行下方显示外部入口地址：`/api/v1/channel-apps/<worldAppId>/instances/<instanceId>/external/…`。

## 运行外部客户端

token 只从环境变量读取，不要写进 URL、命令行参数或提交到仓库。

```sh
SEALCHAT_URL=https://chat.example.com SEALCHAT_WORLD_APP=<worldAppId> SEALCHAT_INSTANCE=<instanceId> SEALCHAT_APP_TOKEN=<token> node clients/node-client.mjs "新的状态"
```

```sh
SEALCHAT_URL=https://chat.example.com SEALCHAT_WORLD_APP=<worldAppId> SEALCHAT_INSTANCE=<instanceId> SEALCHAT_APP_TOKEN=<token> python3 clients/python_client.py "新的状态"
```

世界实例可另设 `SEALCHAT_CHANNEL=<channelId>`（作为 `channel_id` 查询参数，必须属于同一世界）；频道实例总是使用自己的频道。两个客户端各输出一行 JSON 摘要，任一步失败时退出码非 0。浏览器客户端：把 `clients/` 目录放到任意 http(s) 静态服务下打开 `browser-client.html`，在表单里填写地址与 token。

## 网关约定

- REST：只路由到 `sealchat.external.rest(method, path, handler)` 注册过的精确方法与路径。脚本收到 `{method, path, query, channelId, contentType, body}`：JSON 请求体解析为值，其他 UTF-8 文本为字符串。返回值是任意 JSON（200），或 `{status, body, headers}` 响应信封；状态码只能是 2xx/4xx/5xx，header 只允许 `cache-control`、`etag`、`x-app-*`。
- WebSocket：客户端帧 `{"type":"message","data":"<字符串>"}`、`{"type":"ping"}`；服务端帧 `ready`、`message`、`error`、`pong`。脚本通过 `ctx.connection.send(string)` / `close(code, reason)` 操作连接，句柄可以保存下来在其他外部执行中使用。
- 限额：请求体、响应和单帧 64 KiB；每个世界应用 30 次/秒（REST 请求、连接建立和消息帧合计）、最多 16 个在线连接、每连接 64 帧发送队列。超限分别返回 413/429 或错误帧。
- 关闭码：`4401` token 重置、认证失败或首帧超时；`4409` 应用更新/停用/卸载、实例或频道被删除、世界归档或服务器关闭。token 重置时 `onClose` 不再执行。
- 所有外部执行 `ctx.executionUser` 为 `null`，请求里的 `userId` 等字段不会变成身份。

## 测试

- `npm --prefix tools/channel-app run test:parity`：同一 `worker.js` 在 Node adapter 和 Goja 上跑相同用例，比对结果、帧和消息。
- `npm --prefix tools/channel-app run verify:starter`：从干净副本执行 dev/build/check-backend/pack，并导入真实 SealChat（Local 与隔离 fake S3）。
- `go test ./api -run ChannelAppExternal`：真实监听端口上运行上述 Node、Python 客户端和 Chrome 首帧认证。

本地 Dev Host（`npm run dev`）不模拟外部网关；后台的 REST/WS 处理器请用以上测试或真实 SealChat 验证。
