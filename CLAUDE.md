# CLAUDE.md

Read and follow [AGENTS.md](./AGENTS.md) as the canonical engineering and discovery guide for this repository.

Key operating habits for Claude Code:
- **Never bulk-read `docs/upstream/`**. Use `sealchat docs search`, `sealchat docs read <id> --section`, and the routing table in `AGENTS.md`.
- **Use CLI instead of adding SealChat MCP to your MCP server config**: call `sealchat mcp tools`, `sealchat mcp schema <tool> --op <op>`, and `sealchat mcp call <tool> --json` on demand to keep context clean.
- For Channel App changes, run `sealchat app test <dir> --json` (headless, deterministic, exits cleanly) before deploying.
- For `@sealchat/cli` changes, run `npm run build && npm run type-check && npm test`.
- Never echo or commit `sc_mcp_*`, `scapp_*`, `scrb_*` tokens or secret env files.
