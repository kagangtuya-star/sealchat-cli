---
name: sealchat-channel-app
description: End-to-end workflow for creating, developing, headlessly testing, packaging, and deploying SealChat Channel Apps (frontend + optional Goja backend + Workbench mounting) via @sealchat/cli.
---

# SealChat Channel App Development Skill

Use this skill whenever building, modifying, testing, or deploying a SealChat Channel App.

For cross-app work, read `channel-app-interop` in the docs catalog. Declare both imports and exports, request approval, and use `client.apps` or foreground `sealchat.apps`. Resolve by stable manifest ID; present `APP_AMBIGUOUS` candidates to the user. Never pick by array order. Use CAS for shared prefixes and keep the same request ID for the same write. Test multiple manifests with `sealchat app test <root> --workspace --json`.

## 1. Quick Workflow (Create → Test → Pack → Deploy)

```bash
# 1) Create a starter app
npx @sealchat/cli app create apps/my-app --template backend   # or: basic | external-sync | reverse-backend | world-counter

# 2) Validate manifest.json
npx @sealchat/cli app validate apps/my-app --json

# 3) Run headless automated tests (manifest + build + pack + DevRuntime multi-client + dev/test-cases.json)
npx @sealchat/cli app test apps/my-app --json

# 4) Interactive 3-client browser Dev Host (optional, for human visual checks or Playwright)
npx @sealchat/cli app dev apps/my-app --port 5180

# 5) Sync remote SealChat limits (when connected)
npx @sealchat/cli app sync-limits apps/my-app

# 6) Deploy end-to-end via MCP (build -> pack -> multipart upload -> world_install -> optional workbench mount)
npx @sealchat/cli app deploy apps/my-app \
  --world <WORLD_ID> \
  --channel <CHANNEL_ID> \
  --scope channel \
  --update \
  --approve-requested \
  --mount-workbench \
  --json
```

## 2. Architecture & Hard Runtime Constraints

1. **Manifest v1 (`manifest.json`)**:
   - Required: `schemaVersion: 1`, `kind: "sealchat-channel-app"`, `id` (1–100 ASCII `[A-Za-z0-9._-]`), `name`, `frontend: { entry: "frontend/index.html", capabilities: [...] }`.
   - Optional `backend`: `entry` MUST be `"backend/worker.js"`, `defaultScope` (`"channel" | "world"`), `activation` (`"on-demand" | "startup"`), `subscriptions`, `capabilities`.
   - `configSchema`: only `string | number | boolean` + `default`, `required`, `secret`. Secret fields must be `string` and NEVER have a plaintext `default`.
   - `builtins`: `{ "three": "0.185.1" }` to share SealChat's built-in Three.js import map (`import * as THREE from 'three'`).
   - Need full schema details? Run: `npx @sealchat/cli docs read channel-app-framework --section "E. Package / Manifest v1"`

2. **Frontend Sandbox Rules**:
   - Served inside an opaque-origin iframe (`allow-scripts`, NO `allow-same-origin`, NO `allow-modals`).
   - Native `alert()`, `confirm()`, and `prompt()` are silently blocked by the sandbox; always render in-app UI dialogs instead.
   - Never use root-absolute URLs (`/foo.png`, `/assets/...`); use relative paths (`./...`) or `client.assets.url('...')`.
   - Never import `node:*` modules or rely on parent DOM / main-site cookies / `localStorage`.
   - Import the SDK from `@sealchat/channel-app-sdk` (resolved automatically by `@sealchat/cli`).
   - For image uploads, prefer `client.attachments.uploadImage(file)` (`attachments.upload` capability, returns persistent attachment URL) rather than storing base64 images inside Storage (64 KiB/key budget).
   - The host may present the page transparent, frameless, display-only or with bleed (iframe viewport larger than its logical window). Keep the main UI inside `SealChatEmbed.viewport.get().safeArea` (or `var(--sc-safe-left, 0px)` / `--sc-safe-top` / `--sc-safe-width` / `--sc-safe-height`, always with fallbacks); only decoration may paint outside. Subscribe with `SealChatEmbed.viewport.onChanged(cb)`. For transparency, leave `html, body` unpainted and do not declare a dark-only `color-scheme`.
   - Optional `frontend.presentation` (`background`, `chrome`, `bleedPercent`, `interaction`) is the author's recommendation. Older SealChat servers reject unknown manifest fields, so omit it when the package must install there.
   - Hash routing (`#/page`) works; arbitrary History API paths do not.

3. **Backend Worker Rules (`backend/worker.ts` → bundled `backend/worker.js`)**:
   - Compiled by `esbuild` into a single classic ES2020 IIFE script (no ESM imports, no `require`, no Node builtins).
   - Runs in SealChat's **Goja** VM (ES2020) in production and Node adapter in local `DevRuntime` — do NOT use `crypto.randomUUID()`, `TextEncoder`, `Buffer`, `structuredClone`, or ES2022+ APIs.
   - Register handlers on global `sealchat` during top-level initialization:
     - `sealchat.rpc.handle('method', async (ctx, input) => ...)`
     - `sealchat.events.on('topic', async (ctx, payload) => ...)`
     - `sealchat.external.rest('GET', '/path', handler)` / `sealchat.external.ws('/ws', { onOpen, onMessage, onClose })`
   - `ctx.executionUser` is ONLY present in foreground `backend.call` executions; external/background executions have `ctx.executionUser === null` and cannot call `sealchat.messages.send`.
   - Never embed secrets in `frontend/`; read them in `backend/worker.ts` via `await sealchat.secrets.get('apiKey')`.

4. **Storage & Limits**:
   - Key ≤ 128 chars, single value ≤ 64 KiB, namespace ≤ 2 MiB / 256 docs. Use `ifRevision` for compare-and-set concurrency.
   - `events.publish` payload max is **16 KiB** per event — broadcast lightweight change notifications/deltas rather than full large state objects.
   - Default Goja budget: 5 MiB source, 2000 ms base slice plus a shared 3000 ms burst reserve (1 ms restored per 4 ms outside JS), 2000 ms init, 30 s call timeout, 128 KiB payload. Always sync remote budgets via `sealchat app sync-limits` when deploying to custom servers.

## 3. Writing AI-Friendly Automated Tests (`dev/test-cases.json`)

Add `dev/test-cases.json` next to `dev/scenario.json` so `sealchat app test . --json` verifies your app logic deterministically without starting a browser:

```json
{
  "cases": [
    { "name": "read initial state", "client": "alice", "action": "backend.call", "method": "counter.get", "params": {}, "expectEquals": { "count": 0, "updatedBy": "" } },
    { "name": "member writes", "client": "bob", "action": "backend.call", "method": "counter.add", "params": { "delta": 1 }, "expectEquals": { "count": 1, "updatedBy": "bob" } },
    { "name": "invalid input rejected", "client": "alice", "action": "backend.call", "method": "counter.add", "params": { "delta": 9999 }, "expectErrorCode": "INVALID_PARAMS" }
  ]
}
```

Supported actions: `context.get`, `storage.set`, `storage.get`, `storage.delete`, `events.publish`, `backend.call`.
Optional test case assertions:
- `capture`: extract result fields by dot-path (e.g. `{"snapId": "snapshot.id"}`) and reuse via `${vars.snapId}` in later `params`, `key`, `value`, `payload`, `topic`, `method`.
- `expectEvent`: `{ "client": "bob", "topic": "counter.updated", "timeoutMs": 2000, "expectSubset": { "count": 1 } }` to verify real-time event broadcast to another client.

## 4. Deployment, Public Release & Conflict Recovery

- First install via MCP: omit `--update` (or pass `--update` to make deployments idempotent).
- If `world_install` fails at `stage: "configure"` or `stage: "instance"`, the ZIP was already consumed and `details.worldAppId` is returned — fix config/args and call `sealchat mcp call channel_app_manage --input '{"operation":"world_configure",...}'` or re-run `app deploy --update`.
- For platform-level template release (requires `channel_app:admin` + platform admin role):
  `npx @sealchat/cli app publish-template apps/my-app --update-by-app-id --json`
- For public GitHub Releases distribution (FVTT-style `sealchat-app.json` URL install & built-in auto-update):
  - Generate workflow: `npx @sealchat/cli app init-release apps/my-app` (or create with `--with-github-release`)
  - Generate release manifest locally / in CI: `npx @sealchat/cli app release-manifest apps/my-app --zip <zip> --repo <owner/repo> --tag v1.0.0 --json`
  - Full spec: `npx @sealchat/cli docs read channel-app-release-guide`

## 5. On-Demand Reference Lookups

- Dev host, limits & external gateway details: `npx @sealchat/cli docs read channel-app-readme`
- Release manifest (`sealchat-app.json`), GitHub Actions & URL auto-update guide: `npx @sealchat/cli docs read channel-app-release-guide`
- Full framework design & SDK protocol: `npx @sealchat/cli docs search <topic>` then `npx @sealchat/cli docs read channel-app-framework --section "<heading>"`
- MCP deployment schema: `npx @sealchat/cli mcp schema channel_app_manage --op world_install`
