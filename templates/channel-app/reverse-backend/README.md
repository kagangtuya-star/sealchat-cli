# 两个世界，一个后端

本例是最小可运行项目：前台调用 `echo` RPC，worker 用 `sealchat.net.fetch('sealchat:platform-backend', {method:'POST', json:input})` 转发；独立 Node 进程返回可信的世界 ID、实例 ID 和回显文本。`dev/` 不打进 ZIP。以下命令供下一位开发者直接执行。

## 自动验收

在仓库根目录用 **PowerShell** 执行。要求 Node 24+、仓库指定的 Go 工具链、已有的 `ui/node_modules` 和 Go 模块缓存；不安装依赖。不应从 WSL 的 Node 执行 Windows 平台的 esbuild/Vite 依赖。以下复制源码到新的临时项目，不覆盖原示例。

```powershell
$ErrorActionPreference = 'Stop'
$env:GOPROXY = 'off'
$tool = 'tools/sealchat-cli'
$cli = "$tool/dist/cli/bin.mjs"
$app = Join-Path ([IO.Path]::GetTempPath()) ("sealchat-echo-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $app | Out-Null
Get-ChildItem "$tool/templates/channel-app/reverse-backend" -Exclude dist | Copy-Item -Destination $app -Recurse
function RunNode { & node @args; if ($LASTEXITCODE -ne 0) { throw "Node 命令失败：$args" } }
RunNode $cli app validate $app
RunNode $cli app build $app
RunNode $cli app check-backend $app --no-build
RunNode $cli app pack $app --no-build
RunNode "ui/scripts/build-sdk.mjs" --check
RunNode "$tool/scripts/run-tests.mjs" --only reverse-backend
RunNode "$tool/scripts/test-go.mjs" api -run '^TestChannelAppReverseGateway$' -count=1
Get-ChildItem "$app/dist/pack/*.zip"
```

预期：CLI 输出 Goja 校验和 ZIP 的 SHA-256；Node 专项测试用真实外部进程同时服务 A/B，并验证撤权、非模板安装和断线；Go 专项通过真实 WebSocket 验证只认模板 token、可信实例上下文、轮换中断待处理调用、旧凭据失效、离线及世界授权。自动验收不用启动浏览器。

## 手动联调

沿用同一个 PowerShell 会话。外部进程必须继承同一个临时 token；关闭或重开终端后重新生成，不要使用生产 token。

```powershell
$env:SEALCHAT_DEV_BACKEND_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:SEALCHAT_BACKEND_URL = 'ws://127.0.0.1:5180/api/v1/channel-apps/templates/dev/backend/ws'
$hostProcess = Start-Process node -ArgumentList @($cli,'app','dev',"`"$app`"",'--static','--port','5180') -NoNewWindow -PassThru
```

看到 `Dev Host: http://127.0.0.1:5180/` 后执行：

```powershell
try { node "$app/dev/echo-backend.mjs" } finally { Stop-Process -Id $hostProcess.Id -ErrorAction SilentlyContinue }
```

看到 `backend ready` 后打开 Dev Host，在 Alice 和 Bob 两个客户端分别点「发送」，应看到 `A/IA` 和 `B/IB`。按 Ctrl+C 结束联调。把 ZIP 上传到正式平台模板后，在「共享后端」启用反向连接，用模板页提供的 WSS 地址和 `SEALCHAT_BACKEND_TOKEN` 启动同一脚本；各世界从该模板导入、批准能力并启用即可，不需要世界 token。
