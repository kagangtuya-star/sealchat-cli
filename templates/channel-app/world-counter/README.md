# 世界计数器

打开应用或刷新页面只执行 `counter.get`，点击「+1」才执行 `counter.increment`。应用 worker 通过 `sealchat:platform-backend` 转发请求；独立 Node 进程用一条反向 WebSocket 服务多个世界，只按宿主信封的 `worldId` 更新内存中的计数。重启 Node 进程会清零。

## 本地联调

在仓库根目录用 PowerShell 执行，使用 Node 24+、Go 和已有的 `ui/node_modules`：

```powershell
$env:SEALCHAT_DEV_BACKEND_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$app = 'tools/sealchat-cli/templates/channel-app/world-counter'
$cli = 'tools/channel-app/dist/cli/bin.mjs'
$hostProcess = Start-Process node -ArgumentList @($cli,'app', 'dev', $app, '--static', '--port', '5180') -NoNewWindow -PassThru
```

看到 `Dev Host` 后，在同一个 PowerShell 会话中运行：

```powershell
try { node "$app/dev/counter-backend.mjs" } finally { Stop-Process -Id $hostProcess.Id -ErrorAction SilentlyContinue }
```

看到 `backend ready` 后打开 `http://127.0.0.1:5180/`，分别在 Alice（世界 A）和 Bob（世界 B）的应用中加一，重复打开应用确认仍显示原计数。按 Ctrl+C 结束联调。

## 打包与部署

`npx @sealchat/cli app pack tools/sealchat-cli/templates/channel-app/world-counter` 生成可上传的平台模板 ZIP。`dev/` 不会打入 ZIP。上传后启用模板的共享后端，用模板提供的 WSS 地址和模板 token 分别设置 `SEALCHAT_BACKEND_URL` 和 `SEALCHAT_BACKEND_TOKEN`，在独立的 Node 24+ 进程中运行 `dev/counter-backend.mjs`。各世界从同一模板导入、批准能力并启用即可，无需世界 token。
