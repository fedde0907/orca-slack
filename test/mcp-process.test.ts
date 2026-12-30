import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
beforeAll(async () => {
  program = buildProgram()
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orca-slack-mcp-')))
  mkdirSync(join(home, 'work'))
  writeFileSync(join(home, 'preload.mjs'), PRELOAD)
  writeFileSync(join(home, 'conn.settings'), 'SLACK_BOT_TOKEN=bot-credential-for-tests\n')
  mcp = new Client({ name: 'test', version: '1' })
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', pathToFileURL(join(home, 'preload.mjs')).href, join(program.dir, 'dist', 'mcp.js')],
      cwd: join(home, 'work'),
      // As in an MCP setting, where no shell expands the ~.
      env: { HOME: home, USERPROFILE: home, CONNECTOR_ENV_FILE: '~/conn.settings', SLACK_ATTACH_ROOTS: home, FAKE_NETWORK_ERROR: '1' },
      stderr: 'ignore'
    })
  )
}, 60_000)
afterAll(async () => {
  await mcp?.close()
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

  it('keeps the token out of a tool error', { timeout: 60_000 }, async () => {
    const { failed, text } = await call('slack_check_channel', { channel: 'C1' })
    expect(failed).toBe(true)
    expect(text).toContain('Bearer [redacted]')
    expect(text).not.toContain('credential')
  })
})
