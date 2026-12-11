export {
  MCP_PROTOCOL_VERSION,
  SealChatMCPClient,
  SealChatMCPError,
  type MCPCallResult,
  type MCPToolAnnotations,
  type MCPToolDefinition,
  type MCPUploadResult,
  type SealChatMCPClientOptions,
} from './client'
export {
  findProjectConfig,
  getConfigDir,
  getCredentialsPath,
  loadCredentialsStore,
  normalizeServerUrl,
  readDotEnvLocal,
  removeAuthProfile,
  resolveConnection,
  saveAuthProfile,
  saveCredentialsStore,
  writeProjectConfig,
  type AuthProfile,
  type CredentialsStore,
  type ProjectConfig,
  type ResolvedConnection,
} from './config'
export { maskSecret, redactText } from './redact'
