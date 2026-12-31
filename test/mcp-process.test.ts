import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildProgram, PRELOAD } from './fake-slack-server.js'

let program: ReturnType<typeof buildProgram>
let home: string
let mcp: Client
const clients: Client[] = []

async function connect(userHome: string, env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' })
  clients.push(client)
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', pathToFileURL(join(home, 'preload.mjs')).href, join(program.dir, 'dist', 'mcp.js')],
      cwd: join(home, 'work'),
      env: { HOME: userHome, USERPROFILE: userHome, FAKE_NETWORK_ERROR: '1', ...env },
      stderr: 'ignore'
    })
  )
  return client
}

beforeAll(async () => {
  program = buildProgram()
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orca-slack-mcp-')))
  mkdirSync(join(home, 'work'))
  writeFileSync(join(home, 'preload.mjs'), PRELOAD)
  writeFileSync(join(home, 'conn.settings'), 'SLACK_BOT_TOKEN=bot-credential-for-tests\n')
  // As in an MCP setting, where no shell expands the ~.
  mcp = await connect(home, { CONNECTOR_ENV_FILE: '~/conn.settings', SLACK_ATTACH_ROOTS: home })
}, 60_000)
afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()))
  program?.remove()
  rmSync(home, { recursive: true, force: true })
})

async function call(name: string, args: Record<string, unknown>) {
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
  return { failed: Boolean(res.isError), text: res.content[0]!.text }
}

describe('the MCP server as Orca starts it', () => {
  it('protects a settings file moved to a path with ~, by name and through a hard link', async () => {
    linkSync(join(home, 'conn.settings'), join(home, 'work', 'notes.txt'))
    for (const path of [join(home, 'conn.settings'), 'notes.txt']) {
      expect(await call('slack_attach', { channel: 'C1', file_path: path })).toEqual({ failed: true, text: expect.stringContaining("the connector's own files") })
    }
  })

  it('makes the exports folder and names it only where uploads may come from it', { timeout: 60_000 }, async () => {
    const about = async (client: Client) => {
      const { tools } = await client.listTools()
      return ['slack_reply', 'slack_attach'].map((name) => JSON.stringify(tools.find((tool) => tool.name === name)))
    }
    for (const text of await about(mcp)) {
      expect(text).toContain('Save files meant for Slack in a folder listed in SLACK_ATTACH_ROOTS')
      expect(text).not.toContain('exports')
      expect(text).not.toContain(home)
    }
    expect(existsSync(join(home, '.orca-slack', 'exports'))).toBe(false)

    const other = join(home, 'other')
    mkdirSync(other)
    for (const text of await about(await connect(other, { CONNECTOR_ENV_FILE: join(home, 'conn.settings') }))) {
      expect(text).toContain('Save files meant for Slack in ~/.orca-slack/exports')
      expect(text).not.toContain(home)
    }
    const { mode } = statSync(join(other, '.orca-slack', 'exports'))
    if (process.platform !== 'win32') {
      expect(mode & 0o777).toBe(0o700)
    }
  })

  it('keeps the token out of a tool error', { timeout: 60_000 }, async () => {
    const { failed, text } = await call('slack_check_channel', { channel: 'C1' })
    expect(failed).toBe(true)
    expect(text).toContain('Bearer [redacted]')
    expect(text).not.toContain('credential')
  })
})
