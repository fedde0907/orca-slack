import { request, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { combinedWhitelist, isAllowedSender } from '../src/allow.js'
import { loadWhitelist } from '../src/config.js'
import { serverPort, startDashboard, type DashboardDeps } from '../src/dashboard.js'
import type { DecisionConfig } from '../src/decision.js'
import { EventLog } from '../src/events.js'
import { ReplyGate } from '../src/gate.js'
import { Store } from '../src/store.js'
import { fakeSlack } from './fakes.js'

const SECRETS = ['GEMINI-SECRET-KEY', 'xoxb-secret-bot', 'xapp-secret-app', 'decision-secret-token']
const self = { userId: 'UBOT1', botId: 'BSELF1', appId: 'ASELF1' }

type Reply = { status: number; body: string; json: any; headers: Record<string, unknown> }

let server: Server
let port: number
let deps: DashboardDeps
let replies: string[]

function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<Reply> {
  const data = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: `127.0.0.1:${port}`,
          'X-Orca-Slack-Key': 'k',
          ...(data
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(data)),
                Origin: `http://127.0.0.1:${port}`
              }
            : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          replies.push(text)
          let json: unknown = null
          try {
            json = JSON.parse(text)
          } catch {}
          resolve({ status: res.statusCode ?? 0, body: text, json, headers: res.headers })
        })
      }
    )
    req.on('error', reject)
    req.end(data)
  })
}

beforeEach(async () => {
  replies = []
  const store = new Store(':memory:')
  const events = new EventLog()
  const decision: DecisionConfig = {
    kind: 'gemini',
    apiKey: 'GEMINI-SECRET-KEY',
    model: 'gemini-decision-2',
    criteria: 'c',
    threshold: 0.5,
    timeoutMs: 5000,
    failOpen: true
  }
  const slack = fakeSlack({
    userName: async (id) => (id === 'UENV1' ? 'Alice' : null),
    listUsers: async () => [
      { id: 'UALICE', name: 'alice', realName: 'Alice Example', displayName: 'alice', isBot: false, botId: null, appId: null },
      { id: 'UREVIEWBOT', name: 'review-bot', realName: 'review-bot', displayName: null, isBot: true, botId: 'BREV', appId: 'AREV' },
      { id: 'UBOT1', name: 'demo-bot', realName: 'demo-bot', displayName: null, isBot: true, botId: 'BSELF1', appId: 'ASELF1' }
    ]
  })
  deps = {
    store,
    events,
    envWhitelist: loadWhitelist({ ALLOWED_SLACK_USER_IDS: 'UENV1', ALLOWED_SLACK_BOT_IDS: 'BENV1' }),
    self,
    bot: { name: 'demo-bot', teamName: 'Team', teamUrl: 'https://example.slack.com/', orcaBotName: 'demo-bot' },
    key: 'k',
    gate: new ReplyGate(decision, store),
    slack
  }
  server = await startDashboard(deps, 0)
  port = serverPort(server)
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  const all = replies.join('\n')
  for (const secret of SECRETS) {
    expect(all).not.toContain(secret)
  }
})

describe('dashboard server', () => {
  it('listens on 127.0.0.1 only', () => {
    expect((server.address() as { address: string }).address).toBe('127.0.0.1')
  })

  it('serves the page with a strict CSP and no secrets', async () => {
    const res = await call('GET', '/')
    expect(res.status).toBe(200)
    expect(res.body).toContain('Who can ask')
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'")
    expect(res.headers['x-frame-options']).toBe('DENY')
  })

  it('GET /api/status shows bot, gate mode and model, thread count, never the key', async () => {
    deps.store.join('C0AAA', '1.000100', 'chat-1')
    const res = await call('GET', '/api/status')
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      bot: { name: 'demo-bot', userId: 'UBOT1', botId: 'BSELF1', appId: 'ASELF1', orcaBot: 'demo-bot' },
      replyGate: { mode: 'gemini', model: 'gemini-decision-2', threshold: 0.5, failOpen: true, last: null },
      threads: { participating: 1 },
      whitelist: { env: 2, dashboard: 0 }
    })
    const event = { channel: 'C0AAA', threadTs: '1.0', senderId: 'UENV1', postedName: null, source: 'message' as const }
    deps.events.record({ ...event, ts: '2.0', result: 'skipped', reason: 'p=0.21 < 0.50', decided: true }, 1000)
    deps.events.record({ ...event, ts: '3.0', result: 'sent', reason: null }, 2000)
    expect((await call('GET', '/api/status')).json.replyGate.last).toEqual({
      at: 1000,
      result: 'skipped',
      reason: 'p=0.21 < 0.50'
    })
    deps.gate = new ReplyGate(
      { kind: 'http', url: 'https://decider.example/x?key=decision-secret-token', token: 'decision-secret-token', timeoutMs: 1, failOpen: false },
      deps.store
    )
    server.close()
    server = await startDashboard(deps, 0)
    port = serverPort(server)
    const http = await call('GET', '/api/status')
    expect(http.json.replyGate).toMatchObject({ mode: 'http', model: null, threshold: null, timeoutMs: 1, failOpen: false })
  })

  it('adds and removes dashboard entries that take effect at once; .env entries stay fixed', async () => {
    const allowed = combinedWhitelist(deps.envWhitelist, deps.store)
    expect(isAllowedSender({ user: 'UALICE' }, allowed, self)).toBe(false)

    const added = await call('POST', '/api/whitelist', { type: 'user', id: 'ualice', label: '  Alice\n ' })
    expect(added.status).toBe(200)
    expect(added.json).toMatchObject({ ok: true, added: true, entry: { type: 'user', id: 'UALICE', label: 'Alice' } })
    expect(isAllowedSender({ user: 'UALICE' }, allowed, self)).toBe(true)

    const list = await call('GET', '/api/whitelist')
    expect(list.json.entries).toEqual([
      expect.objectContaining({ type: 'user', id: 'UENV1', source: 'env', name: 'Alice' }),
      expect.objectContaining({ type: 'bot', id: 'BENV1', source: 'env' }),
      expect.objectContaining({ type: 'user', id: 'UALICE', source: 'dashboard', label: 'Alice' })
    ])

    const removed = await call('DELETE', '/api/whitelist', { type: 'user', id: 'UALICE' })
    expect(removed.status, removed.body).toBe(200)
    expect(isAllowedSender({ user: 'UALICE' }, allowed, self)).toBe(false)
    expect((await call('DELETE', '/api/whitelist', { type: 'user', id: 'UALICE' })).status).toBe(404)

    expect((await call('DELETE', '/api/whitelist', { type: 'user', id: 'UENV1' })).status).toBe(409)
    expect((await call('POST', '/api/whitelist', { type: 'bot', id: 'BENV1' })).status).toBe(409)
    expect(isAllowedSender({ user: 'UENV1' }, allowed, self)).toBe(true)
  })

  it('refuses bad input and the bot itself', async () => {
    for (const body of [
      { type: 'admin', id: 'U123' },
      { type: 'user', id: 'B123' },
      { type: 'bot', id: 'U123' },
      { type: 'app', id: 'A1 2' },
      { type: 'user', id: 'U123', label: 'x'.repeat(81) },
      { type: 'user', id: 'U123', label: 5 },
      { type: 'user' }
    ]) {
      const res = await call('POST', '/api/whitelist', body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    for (const body of [
      { type: 'user', id: 'UBOT1' },
      { type: 'bot', id: 'BSELF1' },
      { type: 'app', id: 'aself1' }
    ]) {
      const res = await call('POST', '/api/whitelist', body)
      expect(res.status).toBe(400)
      expect(res.json.error).toContain('bot itself')
    }
    expect(deps.store.listWhitelist()).toEqual([])
    expect((await call('POST', '/api/whitelist', '{not json')).status).toBe(400)
    expect((await call('POST', '/api/whitelist', [1])).status).toBe(400)
  })

  it('refuses other sites, rebinding hosts and form posts', async () => {
    const entry = { type: 'user', id: 'UALICE' }
    expect((await call('POST', '/api/whitelist', entry, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('POST', '/api/whitelist', entry, { Origin: 'null' })).status).toBe(403)
    expect((await call('POST', '/api/whitelist', entry, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await call('POST', '/api/whitelist', entry, { 'Content-Type': 'text/plain' })).status).toBe(415)
    expect((await call('GET', '/api/status', undefined, { Host: `evil.example:${port}` })).status).toBe(403)
    expect((await call('GET', '/api/directory?q=', undefined, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await call('POST', '/api/whitelist', entry, { Host: 'evil.example' })).status).toBe(403)
    expect(deps.store.listWhitelist()).toEqual([])
    expect((await call('POST', '/api/whitelist', entry, { Origin: `http://localhost:${port}`, Host: `localhost:${port}` })).status).toBe(200)
  })

  it('refuses the bot\'s own app id learned from the directory when bots.info gave none', async () => {
    deps.self.appId = undefined
    await call('GET', '/api/directory?q=')
    expect((await call('POST', '/api/whitelist', { type: 'app', id: 'ASELF1' })).status).toBe(400)
    expect((await call('POST', '/api/whitelist', { type: 'app', id: 'AREV' })).status).toBe(200)
    deps.self.appId = 'ASELF1'
  })

  it('searches the workspace without the bot itself, and reports a missing scope', async () => {
    deps.store.addWhitelist('user', 'UALICE', null)
    const res = await call('GET', '/api/directory?q=')
    expect(res.json.users.map((u: { id: string }) => u.id)).toEqual(['UALICE', 'UREVIEWBOT'])
    expect(res.json.users[0].listed).toBe(true)
    const found = await call('GET', '/api/directory?q=rev')
    expect(found.json.users).toEqual([expect.objectContaining({ id: 'UREVIEWBOT', isBot: true, appId: 'AREV' })])

    server.close()
    deps.slack = fakeSlack({
      listUsers: async () => {
        throw Object.assign(new Error('An API error occurred: missing_scope'), { data: { error: 'missing_scope' } })
      }
    })
    server = await startDashboard(deps, 0)
    port = serverPort(server)
    const failed = await call('GET', '/api/directory?q=a')
    expect(failed.status).toBe(503)
    expect(failed.json.error).toBe('missing_scope')
    expect((await call('GET', '/api/directory?q=ab')).status).toBe(503)
    expect((await call('POST', '/api/whitelist', { type: 'user', id: 'UMANUAL1', label: 'by hand' })).status).toBe(200)
  })

  it('answers no API request without the key, and the page itself holds no data', async () => {
    const entry = { type: 'user', id: 'UALICE' }
    for (const key of ['', 'K', 'kk']) {
      expect((await call('GET', '/api/status', undefined, { 'X-Orca-Slack-Key': key })).status).toBe(401)
      expect((await call('POST', '/api/whitelist', entry, { 'X-Orca-Slack-Key': key })).status).toBe(401)
    }
    expect(deps.store.listWhitelist()).toEqual([])
    expect((await call('GET', '/', undefined, { 'X-Orca-Slack-Key': '' })).body).not.toContain('UENV1')
  })

  it('lists followed threads and leaves one', async () => {
    deps.store.join('C0AAA', '1700000000.000100', 'chat-1')
    deps.store.join('C0BBB', '1700000001.000200', 'chat-2')
    deps.store.leave('C0BBB', '1700000001.000200')
    const res = await call('GET', '/api/threads')
    expect(res.json.threads).toEqual([
      expect.objectContaining({
        channel: 'C0AAA',
        channelName: 'general',
        threadTs: '1700000000.000100',
        chatId: 'chat-1',
        link: 'https://example.slack.com/archives/C0AAA/p1700000000000100'
      })
    ])
    expect((await call('POST', '/api/threads/leave', { channel: 'C0AAA', threadTs: 'x' })).status).toBe(400)
    expect((await call('POST', '/api/threads/leave', { channel: 'C0BBB', threadTs: '1700000001.000200' })).status).toBe(404)
    const left = await call('POST', '/api/threads/leave', { channel: 'C0AAA', threadTs: '1700000000.000100' })
    expect(left.status).toBe(200)
    expect(deps.store.isParticipating('C0AAA', '1700000000.000100')).toBe(false)
    expect((await call('GET', '/api/threads')).json.threads).toEqual([])
  })

  it('shows recent events newest first with names', async () => {
    for (let i = 0; i < 60; i++) {
      deps.events.record({
        channel: 'C0AAA',
        threadTs: '1.0',
        ts: `${i}.0`,
        senderId: 'UENV1',
        postedName: null,
        source: 'message',
        result: i % 2 ? 'skipped' : 'sent',
        reason: i % 2 ? 'people talking' : null
      })
    }
    const res = await call('GET', '/api/events')
    expect(res.json.events).toHaveLength(50)
    expect(res.json.events[0]).toMatchObject({
      ts: '59.0',
      result: 'skipped',
      reason: 'people talking',
      senderName: 'Alice',
      channelName: 'general'
    })
    expect((await call('GET', '/api/events?limit=5')).json.events).toHaveLength(5)
    expect((await call('GET', '/api/nope')).status).toBe(404)
  })
})
