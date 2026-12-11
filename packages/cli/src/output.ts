import { redactText, SealChatMCPError } from '../../mcp-client/src/index'

export function printOutput(data: unknown, options: { json?: boolean; text?: string } = {}) {
  if (options.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (options.text !== undefined) {
    console.log(options.text)
    return
  }
  console.log(JSON.stringify(data, null, 2))
}

export function printError(error: unknown, jsonMode = false) {
  if (error instanceof SealChatMCPError) {
    if (jsonMode) {
      console.error(JSON.stringify({ ok: false, error: error.toJSON() }, null, 2))
    } else {
      console.error(`Error [${error.code}]: ${error.message}`)
      if (error.details) {
        console.error(`Details: ${redactText(JSON.stringify(error.details))}`)
      }
    }
    return
  }
  const message = redactText(error instanceof Error ? error.message : String(error))
  if (jsonMode) {
    console.error(JSON.stringify({ ok: false, error: { code: 'cli_error', message } }, null, 2))
  } else {
    console.error(`Error: ${message}`)
  }
}
