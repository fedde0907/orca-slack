import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const { WebSocketServer } = createRequire(require.resolve('@slack/socket-mode', { paths: [require.resolve('@slack/bolt')] }))('ws')

/** The real program, compiled where it finds its packages. */
export function buildProgram(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(root, 'node_modules', '.orca-slack-test-'))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
  const built = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json'), '--outDir', join(dir, 'dist')], { encoding: 'utf8' })
  if (built.status !== 0) {
    throw new Error(built.stdout + built.stderr)
  }
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Sends every https request of the program to the fake, so nothing reaches Slack. */
export const PRELOAD = `
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
https.request = (options, callback) => {
  if (process.env.FAKE_NETWORK_ERROR) {
    throw new Error('cannot connect, request was ' + JSON.stringify(options.headers))
  }
  return http.request({ ...options, protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port: process.env.FAKE_SLACK_PORT, agent: undefined }, callback)
}
syncBuiltinESMExports()
`

const FAKE_ORCA = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (process.env.FAKE_ORCA_ERROR) {
  console.log(JSON.stringify({ ok: false, error: { message: process.env.FAKE_ORCA_ERROR } }))
  process.exit(1)
}
const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')
setTimeout(() => {
  fs.appendFileSync(process.env.FAKE_ORCA_LOG, JSON.stringify({ args, body, env: Object.keys(process.env) }) + '\\n')
  console.log(JSON.stringify({ ok: true, result: { message: { id: 'm', to_handle: 'orca_session_id:chat-1' } } }))
}, Number(process.env.FAKE_ORCA_DELAY_MS))
`

export type SentToOrca = { args: string[]; body: string; env: string[] }
type SlackEvent = Record<string, unknown>
type Socket = { send(data: string): void; terminate(): void; close(): void; readyState: number }

export async function until(what: string, done: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) {
      throw new Error(`waited ${ms} ms for: ${what}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Slack's Web API and Socket Mode on this computer, and the connector running against them. */
export async function startConnector(
  program: string,
  options: { env?: Record<string, string>; resend?: boolean; orcaDelayMs?: number; answer?: (method: string) => object | undefined } = {}
) {
  const home = mkdtempSync(join(tmpdir(), 'orca-slack-process-'))
  const pending = new Map<string, string>()
  const acked: string[] = []
  let socket: Socket | null = null
  let connections = 0
  let onAck = (_id: string) => {}
  const posts: string[] = []
  const server = createServer((req, res) => {
    const method = (req.url ?? '').replace('/api/', '')
    let body = ''
    req.on('data', (data) => (body += data))
    req.on('end', () => method === 'chat.postMessage' && posts.push(body))
    const known: Record<string, object> = {
      'auth.test': { user: 'demo-bot', user_id: 'UBOT', bot_id: 'BBOT' },
      'apps.connections.open': { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` }
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, ...(options.answer?.(method) ?? known[method] ?? {}) }))
  })
  new WebSocketServer({ server }).on('connection', (ws: Socket & { on(event: 'message', run: (data: Buffer) => void): void }) => {
    socket = ws
    connections++
    ws.send(JSON.stringify({ type: 'hello' }))
    ws.on('message', (data) => {
      const id = JSON.parse(String(data)).envelope_id as string
      acked.push(id)
      onAck(id)
    })
    for (const envelope of pending.values()) {
      ws.send(envelope)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

  const preload = join(home, 'preload.mjs')
  const orcaCli = join(home, 'orca')
  const orcaLog = join(home, 'orca.log')
  mkdirSync(join(home, 'tmp'))
  // The stand-in for Orca's CLI has no file extension, so the nearest package.json decides how Node reads it.
  writeFileSync(join(home, 'package.json'), '{"type":"commonjs"}')
  writeFileSync(preload, PRELOAD)
  writeFileSync(orcaCli, FAKE_ORCA)
  chmodSync(orcaCli, 0o755)
  writeFileSync(join(home, '.env'), '')
  const child: ChildProcess = spawn(process.execPath, ['--import', pathToFileURL(preload).href, join(program, 'dist', 'index.js')], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: join(home, 'tmp'),
      CONNECTOR_ENV_FILE: join(home, '.env'),
      FAKE_SLACK_PORT: String((server.address() as AddressInfo).port),
      FAKE_ORCA_LOG: orcaLog,
      FAKE_ORCA_DELAY_MS: String(options.orcaDelayMs ?? 0),
      SLACK_BOT_TOKEN: 'bot-credential-for-tests',
      SLACK_APP_TOKEN: 'app-credential-for-tests',
      ORCA_BOT_NAME: 'demo-bot',
      ORCA_CLI: orcaCli,
      ALLOWED_SLACK_USER_IDS: 'UALICE',
      DASHBOARD_PORT: '0',
      ...options.env
    }
  })
  let output = ''
  let exitCode: number | null = null
  child.stdout!.on('data', (data) => (output += data))
  child.stderr!.on('data', (data) => (output += data))
  const exited = new Promise<void>((resolve) => child.on('close', (code) => ((exitCode = code), resolve())))

  const wrap = (id: string, event: SlackEvent) =>
    JSON.stringify({
      envelope_id: id,
      type: 'events_api',
      payload: { type: 'event_callback', team_id: 'T1', authorizations: [{ team_id: 'T1', user_id: 'UBOT', is_bot: true }], event }
    })
  return {
    output: () => output,
    exitCode: () => exitCode,
    exited,
    acked,
    posts,
    home,
    connections: () => connections,
    open: () => socket?.readyState === 1,
    connected: () => until('the connector to connect', () => output.includes('connected as')),
    /** Sends an event; with `resend` it comes again on each new connection until settle(). */
    send(id: string, event: SlackEvent) {
      const envelope = wrap(id, event)
      if (options.resend) {
        pending.set(id, envelope)
      }
      socket!.send(envelope)
    },
    /** An event from while nobody was connected; Slack holds it for the next connection. */
    hold(id: string, event: SlackEvent) {
      pending.set(id, wrap(id, event))
    },
    onAck(run: (id: string) => void) {
      onAck = run
    },
    settle: (id: string) => pending.delete(id),
    /** What Slack does every few hours: asks the client to come back on a new connection. */
    askToReconnect: () => socket!.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' })),
    cut: () => socket!.terminate(),
    sentToOrca: (): SentToOrca[] =>
      existsSync(orcaLog)
        ? readFileSync(orcaLog, 'utf8')
            .split('\n')
            // What follows the last line break is still being written.
            .slice(0, -1)
            .map((line) => JSON.parse(line) as SentToOrca)
        : [],
    async stop() {
      if (exitCode === null) {
        child.kill('SIGKILL')
      }
      await exited
      server.closeAllConnections()
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  }
}
