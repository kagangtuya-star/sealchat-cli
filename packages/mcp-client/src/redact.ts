const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  [/\bsc_mcp_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'sc_mcp_<redacted>'],
  [/\bsc_oauth(?:_r)?_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'sc_oauth_<redacted>'],
  [/\bscapp_[A-Za-z0-9_.-]+/g, 'scapp_<redacted>'],
  [/\bscrb_[A-Za-z0-9_.-]+/g, 'scrb_<redacted>'],
  [/(Authorization\s*:\s*Bearer\s+)[^\s"']+/gi, '$1<redacted>'],
]

export function redactText(input: string): string {
  let out = input
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function maskSecret(value: string): string {
  if (!value) return ''
  if (value.length <= 12) return '***'
  return `${value.slice(0, 10)}...${value.slice(-4)}`
}
