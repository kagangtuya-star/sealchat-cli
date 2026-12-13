import fs from 'node:fs'
import path from 'node:path'
import { normalizeServerUrl } from './config'
import { redactText } from './redact'

export const MCP_PROTOCOL_VERSION = '2025-06-18'

export interface MCPToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface MCPToolDefinition {
  name: string
  title?: string
  description?: string
  inputSchema?: Record<string, any>
  annotations?: MCPToolAnnotations
  _meta?: Record<string, any>
}

export interface MCPCallResult<T = any> {
  tool: string
  isError: boolean
  data: T
  text: string
  raw: any
}

export interface MCPUploadResult {
  id: string
  filename: string
  size: number
  mimeType: string
  isTemp: boolean
}

export class SealChatMCPError extends Error {
  code: string
  details?: Record<string, any>
  httpStatus?: number
  tool?: string

  constructor(code: string, message: string, options: { details?: Record<string, any>; httpStatus?: number; tool?: string } = {}) {
    super(redactText(message))
    this.name = 'SealChatMCPError'
    this.code = code
    this.details = options.details
    this.httpStatus = options.httpStatus
    this.tool = options.tool
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
      ...(this.httpStatus ? { httpStatus: this.httpStatus } : {}),
      ...(this.tool ? { tool: this.tool } : {}),
    }
  }
}

export interface SealChatMCPClientOptions {
  url: string
  apiKey: string
  timeoutMs?: number
  clientName?: string
  clientVersion?: string
  fetchImpl?: typeof fetch
}

export class SealChatMCPClient {
  readonly baseUrl: string
  readonly mcpUrl: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly clientName: string
  private readonly clientVersion: string
  private readonly fetchImpl: typeof fetch
  private nextId = 1
  private protocolVersion = MCP_PROTOCOL_VERSION
  private initialized = false

  constructor(options: SealChatMCPClientOptions) {
    this.baseUrl = normalizeServerUrl(options.url)
    this.mcpUrl = `${this.baseUrl}/mcp`
    this.apiKey = options.apiKey.trim()
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.clientName = options.clientName || '@sealchat/cli'
    this.clientVersion = options.clientVersion || '0.1.0'
    this.fetchImpl = options.fetchImpl || globalThis.fetch
  }

  private async rpc<T = any>(method: string, params?: Record<string, any>, timeoutMs = this.timeoutMs): Promise<T> {
    const id = this.nextId++
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res: Response
    let rawText: string
    try {
      res = await this.fetchImpl(this.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${this.apiKey}`,
          'MCP-Protocol-Version': this.protocolVersion,
        },
        body,
        signal: controller.signal,
      })
      rawText = await res.text()
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new SealChatMCPError('timeout', `MCP request timed out after ${timeoutMs}ms (${method})`)
      }
      throw new SealChatMCPError('network_error', `Failed to reach ${this.mcpUrl}: ${err?.message || err}`)
    } finally {
      clearTimeout(timer)
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase()

    if (!res.ok) {
      let parsed: any = null
      try {
        parsed = JSON.parse(rawText)
      } catch {
        // non-JSON HTTP error
      }
      const code = parsed?.code || httpStatusToCode(res.status)
      const message = parsed?.message || parsed?.error?.message || rawText.trim() || `HTTP ${res.status}`
      throw new SealChatMCPError(code, message, { httpStatus: res.status, details: parsed?.details })
    }

    const envelope = contentType.includes('text/event-stream')
      ? parseSSEJsonRpc(rawText)
      : JSON.parse(rawText)

    if (envelope?.error) {
      throw new SealChatMCPError(
        String(envelope.error.code ?? 'rpc_error'),
        envelope.error.message || 'MCP JSON-RPC error',
        { details: envelope.error.data },
      )
    }
    return envelope.result as T
  }

  async initialize(): Promise<any> {
    const result = await this.rpc('initialize', {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: {
        name: this.clientName,
        version: this.clientVersion,
      },
    })
    if (typeof result?.protocolVersion === 'string' && result.protocolVersion) {
      this.protocolVersion = result.protocolVersion
    }
    this.initialized = true
    return result
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize()
    }
  }

  async listTools(): Promise<MCPToolDefinition[]> {
    await this.ensureInitialized()
    const tools: MCPToolDefinition[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 20; guard++) {
      const result = await this.rpc<{ tools?: MCPToolDefinition[]; nextCursor?: string }>(
        'tools/list',
        cursor ? { cursor } : {},
      )
      if (Array.isArray(result?.tools)) {
        tools.push(...result.tools)
      }
      if (!result?.nextCursor) break
      cursor = result.nextCursor
    }
    return tools
  }

  async callTool<T = any>(
    name: string,
    args: Record<string, any> = {},
    options: { allowError?: boolean; timeoutMs?: number } = {},
  ): Promise<MCPCallResult<T>> {
    await this.ensureInitialized()
    const result = await this.rpc<any>('tools/call', {
      name,
      arguments: args,
    }, options.timeoutMs)
    const text = extractTextContent(result)
    const data = extractStructuredData(result, text)
    const isError = Boolean(result?.isError)

    if (isError && !options.allowError) {
      const code = (data && typeof data === 'object' && typeof data.code === 'string' && data.code) || 'tool_error'
      const message =
        (data && typeof data === 'object' && typeof data.message === 'string' && data.message) ||
        text ||
        `MCP tool ${name} failed`
      const details = data && typeof data === 'object' && data.details && typeof data.details === 'object'
        ? data.details
        : undefined
      throw new SealChatMCPError(code, message, { details, tool: name })
    }

    return {
      tool: name,
      isError,
      data: data as T,
      text,
      raw: result,
    }
  }

  async uploadFile(
    filePath: string,
    profile: 'attachment' | 'audio' | 'theater_media' | 'text' | 'channel_app' = 'attachment',
    filename?: string,
  ): Promise<MCPUploadResult> {
    const absPath = path.resolve(filePath)
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new SealChatMCPError('invalid_argument', `File not found: ${absPath}`)
    }
    const infoRes = await this.callTool<any>('file_upload_info', profile === 'attachment' ? {} : { profile })
    const info = infoRes.data || {}
    const stat = fs.statSync(absPath)
    if (typeof info.maxBytes === 'number' && info.maxBytes > 0 && stat.size > info.maxBytes) {
      throw new SealChatMCPError(
        'file_too_large',
        `File ${path.basename(absPath)} is ${stat.size} bytes, exceeding server limit ${info.maxBytes} bytes for profile=${profile}`,
      )
    }

    const uploadPath: string = typeof info.path === 'string' && info.path
      ? info.path
      : `/api/v1/mcp/uploads${profile === 'attachment' ? '' : `?profile=${encodeURIComponent(profile)}`}`
    const uploadUrl = resolveUploadUrl(this.baseUrl, uploadPath)
    const fieldName: string = typeof info.field === 'string' && info.field ? info.field : 'file'

    const bytes = fs.readFileSync(absPath)
    const mime = guessUploadMime(absPath, profile)
    const form = new FormData()
    form.append(fieldName, new Blob([bytes], { type: mime }), filename || path.basename(absPath))

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 120_000))
    let res: Response
    try {
      res = await this.fetchImpl(uploadUrl, {
        method: typeof info.method === 'string' && info.method ? info.method : 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
        signal: controller.signal,
      })
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new SealChatMCPError('timeout', `Upload timed out (${uploadUrl})`)
      }
      throw new SealChatMCPError('network_error', `Upload failed (${uploadUrl}): ${err?.message || err}`)
    } finally {
      clearTimeout(timer)
    }

    const text = await res.text()
    let parsed: any = null
    try {
      parsed = JSON.parse(text)
    } catch {
      // non-JSON
    }
    if (!res.ok) {
      throw new SealChatMCPError(
        parsed?.code || httpStatusToCode(res.status),
        parsed?.message || text.trim() || `Upload HTTP ${res.status}`,
        { httpStatus: res.status, details: parsed?.details },
      )
    }
    return parsed as MCPUploadResult
  }
}

function resolveUploadUrl(baseUrl: string, uploadPath: string): string {
  if (/^https?:\/\//i.test(uploadPath)) return uploadPath
  const parsedBase = new URL(baseUrl)
  const basePath = parsedBase.pathname.replace(/\/+$/, '')
  if (uploadPath.startsWith('/')) {
    // SealChat file_upload_info returns a path that already includes webUrl when configured.
    if (basePath && !uploadPath.startsWith(`${basePath}/`) && uploadPath !== basePath) {
      return `${parsedBase.origin}${basePath}${uploadPath}`
    }
    return `${parsedBase.origin}${uploadPath}`
  }
  return `${baseUrl}/${uploadPath}`
}

function guessUploadMime(filePath: string, profile: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (profile === 'channel_app' || ext === '.zip') return 'application/zip'
  if (ext === '.html' || ext === '.htm') return 'text/html'
  if (ext === '.txt' || ext === '.md') return 'text/plain'
  if (ext === '.json') return 'application/json'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.mp3') return 'audio/mpeg'
  if (ext === '.ogg') return 'audio/ogg'
  if (ext === '.wav') return 'audio/wav'
  if (ext === '.mp4') return 'video/mp4'
  if (ext === '.webm') return 'video/webm'
  return 'application/octet-stream'
}

function httpStatusToCode(status: number): string {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 413) return 'payload_too_large'
  if (status === 429) return 'rate_limited'
  if (status === 503) return 'mcp_disabled'
  return `http_${status}`
}

function parseSSEJsonRpc(raw: string): any {
  const dataLines: string[] = []
  let lastJson: any = null
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    } else if (line.trim() === '' && dataLines.length) {
      const payload = dataLines.join('\n')
      dataLines.length = 0
      try {
        lastJson = JSON.parse(payload)
      } catch {
        // ignore non-JSON SSE events
      }
    }
  }
  if (dataLines.length) {
    try {
      lastJson = JSON.parse(dataLines.join('\n'))
    } catch {
      // ignore
    }
  }
  if (!lastJson) throw new SealChatMCPError('invalid_response', 'Empty or unparseable SSE response from MCP server')
  return lastJson
}

function extractTextContent(result: any): string {
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter((item: any) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('\n')
}

function extractStructuredData(result: any, text: string): any {
  if (result?.structuredContent !== undefined) return result.structuredContent
  if (text) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return result
}
