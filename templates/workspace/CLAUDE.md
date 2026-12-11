# CLAUDE.md

Read and follow [AGENTS.md](./AGENTS.md) as the canonical guide for this SealChat developer workspace.

Quick rules for Claude Code:
- Read only the relevant `.agents/skills/<skill>/SKILL.md` for the current task.
- Query docs incrementally with `npx @sealchat/cli docs search` and `npx @sealchat/cli docs read <id> --section "<heading>"`.
- Use `npx @sealchat/cli mcp ...` and `npx @sealchat/cli app ...` with `--json` for deterministic automation.
- Always run `npx @sealchat/cli app test <appDir> --json` before deploying.
- Never print, log, or commit `sc_mcp_*`, `scapp_*`, `scrb_*` tokens or `.env.local` / `.env.secrets`.
