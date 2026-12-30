import { join } from 'node:path'

/** Bot names in `orca bot list --json`; names are compared whole, spaces included. */
export function parseBotNames(stdout: string): string[] {
  const bots = (JSON.parse(stdout) as { result?: { bots?: { name?: unknown }[] } }).result?.bots ?? []
  return bots.map((bot) => bot.name).filter((name): name is string => typeof name === 'string')
}

/** One POSIX shell word: safe characters stay bare, anything else is single-quoted. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** The command that gives the bot the Slack MCP tools, ready to paste into a shell. */
export function toolsAddCommand(orcaCli: string, nodePath: string, root: string, botName: string): string {
  const server = `${nodePath} ${join(root, 'dist', 'mcp.js')}`
  return `${shellWord(orcaCli)} bot tools add ${shellWord(server)} --name slack --bot ${shellWord(botName)}`
}
