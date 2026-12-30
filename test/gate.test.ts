import { request, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { serverPort, startDashboard, type DashboardDeps } from '../src/dashboard.js'
import type { DecisionConfig, FetchLike } from '../src/decision.js'
import { EventLog } from '../src/events.js'
import { GATE_HISTORY_SIZE, ReplyGate } from '../src/gate.js'
import { handleSlackEvent, type HandlerDeps } from '../src/handler.js'
import type { SendToBot } from '../src/orca.js'
import { ThinkingTimeouts } from '../src/status.js'
import { Store } from '../src/store.js'
import { fakeSlack } from './fakes.js'

const KEY = 'GEMINI-SECRET-KEY'
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const gemini = (noul: number) => json({ answers: { should_reply: { type: 'noul', noul, confidence: Math.max(noul, 1 - noul) } } })

const geminiBase = (over: Partial<Extract<DecisionConfig, { kind: 'gemini' }>> = {}): DecisionConfig => ({
  kind: 'gemini',
  apiKey: KEY,
  model: 'gemini-decision-2',
  criteria: 'Is this for {botName}?',
  threshold: 0.5,
  timeoutMs: 5_000,
  failOpen: true,
  ...over
})

type FetchCall = { url: string; body: any }
type Reply = { status: number; body: string; json: any }

/** One connector: the handler and the dashboard share the store, the gate and a fake Gemini. */
async function setup(base: DecisionConfig | null = geminiBase()) {
  const store = new Store(':memory:')
  const slack = fakeSlack()
  const gate = new ReplyGate(base, store)
  const calls: FetchCall[] = []
  let answer: () => Response | Promise<Response> = () => gemini(0.64)
  let clock = 1_000
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body as string) })
    clock += 25
    return answer()
  }
  const sent: SendToBot[] = []
  const handler: HandlerDeps = {
    store,
    slack,
    orca: {
      sendToBot: async (req) => {
        sent.push(req)
        return { messageId: 'm', chatId: 'chat-a' }
      }
    },
    downloadFiles: async () => ({ paths: [], failed: [] }),
    allowed: { userIds: new Set(['U1']), botIds: new Set(), appIds: new Set() },
    self: { userId: 'UBOT', botId: 'BSELF' },
    thinkingStatus: 'Thinking...',
    statusTimer: new ThinkingTimeouts(slack, 0),
    decision: { gate, botName: 'demo-bot', fetch, now: () => clock }
  }
  store.join('C1', '1.0', 'chat-a')
  const dashboard: DashboardDeps = {
    store,
    events: new EventLog(),
    envWhitelist: { userIds: new Set(['U1']), botIds: new Set(), appIds: new Set() },
    self: { userId: 'UBOT', botId: 'BSELF', appId: 'ASELF' },
    bot: { name: 'demo-bot', teamName: 'Team', teamUrl: null, orcaBotName: 'demo-bot' },
    gate,
    key: 'k',
    decisionFetch: fetch,
    slack,
    now: () => clock
  }
  const server = await startDashboard(dashboard, 0)
  servers.push(server)
  const port = serverPort(server)
  let n = 10
  const followUp = (text = 'thanks all') =>
    handleSlackEvent(handler, { channel: 'C1', channel_type: 'channel', user: 'U1', ts: `${n++}.0`, thread_ts: '1.0', text }, 'message')
  return {
    store,
    slack,
    gate,
    calls,
    sent,
    followUp,
    answer: (fn: () => Response | Promise<Response>) => {
      answer = fn
    },
    tick: (ms = 1_000) => {
      clock += ms
    },
    call: (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      send(port, method, path, body, headers)
  }
}

const servers: Server[] = []
const replies: string[] = []

function send(port: number, method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Reply> {
  const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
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
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(data)), Origin: `http://127.0.0.1:${port}` }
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
          let parsed: unknown = null
          try {
            parsed = JSON.parse(text)
          } catch {}
          resolve({ status: res.statusCode ?? 0, body: text, json: parsed })
        })
      }
    )
    req.on('error', reject)
    req.end(data)
  })
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))))
  expect(replies.splice(0).join('\n')).not.toContain(KEY)
})

describe('GET/PUT /api/gate', () => {
  it('starts from .env, and a change applies to the very next handleSlackEvent without a restart', async () => {
    const t = await setup()
    const initial = await t.call('GET', '/api/gate')
    expect(initial.json).toMatchObject({
      mode: 'gemini',
      available: true,
      model: 'gemini-decision-2',
      settings: { enabled: true, threshold: 0.5, failOpen: true, criteria: 'Is this for {botName}?' },
      overridden: []
    })

    expect(await t.followUp()).toBe('sent')

    const raised = await t.call('PUT', '/api/gate', { threshold: 0.8 })
    expect(raised.status, raised.body).toBe(200)
    expect(raised.json.settings.threshold).toBe(0.8)
    expect(await t.followUp()).toBe('skipped')

    expect((await t.call('PUT', '/api/gate', { criteria: '  Does {botName} need to act?  ' })).status).toBe(200)
    await t.followUp()
    expect(t.calls.at(-1)!.body.questions.should_reply.instructions).toBe('Does demo-bot need to act?')

    t.answer(() => json({}, 503))
    expect(await t.followUp()).toBe('sent')
    expect((await t.call('PUT', '/api/gate', { failOpen: false })).status).toBe(200)
    expect(await t.followUp()).toBe('skipped')

    const asked = t.calls.length
    expect((await t.call('PUT', '/api/gate', { enabled: false })).status).toBe(200)
    expect(await t.followUp()).toBe('sent')
    expect(t.calls).toHaveLength(asked)

    const stored = await t.call('GET', '/api/gate')
    expect(stored.json.overridden.sort()).toEqual(['criteria', 'enabled', 'failOpen', 'threshold'])
    expect(new ReplyGate(geminiBase(), t.store).settings()).toEqual({
      enabled: false,
      threshold: 0.8,
      failOpen: false,
      criteria: 'Does {botName} need to act?'
    })

    const reset = await t.call('POST', '/api/gate/reset', {})
    expect(reset.json.settings).toEqual({ enabled: true, threshold: 0.5, failOpen: true, criteria: 'Is this for {botName}?' })
    expect(reset.json.overridden).toEqual([])
    t.answer(() => gemini(0.64))
    expect(await t.followUp()).toBe('sent')
    expect(t.calls).toHaveLength(asked + 1)
  })

  it('refuses bad values and changes nothing when any field is bad', async () => {
    const t = await setup()
    for (const body of [
      { threshold: 1.5 },
      { threshold: -0.1 },
      { threshold: 'abc' },
      { threshold: null },
      { criteria: '   ' },
      { criteria: 'x'.repeat(2001) },
      { criteria: 5 },
      { enabled: 'yes' },
      { failOpen: 1 },
      { apiKey: 'x' },
      {},
      { threshold: 0.9, enabled: 'no' }
    ]) {
      const res = await t.call('PUT', '/api/gate', body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    expect(t.gate.overridden()).toEqual([])
    expect((await t.call('PUT', '/api/gate', { threshold: 0.333 })).json.settings.threshold).toBe(0.33)
  })

  it('keeps threshold and criteria to Gemini and refuses changes when no decider is configured', async () => {
    const http = await setup({ kind: 'http', url: 'https://decide.test/x', token: 'decision-token', timeoutMs: 1000, failOpen: true })
    expect((await http.call('PUT', '/api/gate', { threshold: 0.7 })).status).toBe(409)
    expect((await http.call('PUT', '/api/gate', { failOpen: false })).json.settings.failOpen).toBe(false)
    const off = await setup(null)
    expect((await off.call('GET', '/api/gate')).json).toMatchObject({ mode: 'off', available: false, settings: { enabled: false } })
    expect((await off.call('PUT', '/api/gate', { enabled: true })).status).toBe(409)
    expect(await off.followUp()).toBe('sent')
  })

  it('refuses changes from other sites and non-JSON bodies', async () => {
    const t = await setup()
    expect((await t.call('PUT', '/api/gate', { threshold: 0.9 }, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await t.call('PUT', '/api/gate', { threshold: 0.9 }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await t.call('PUT', '/api/gate', { threshold: 0.9 }, { 'Content-Type': 'text/plain' })).status).toBe(415)
    expect((await t.call('POST', '/api/gate/reset', {}, { Origin: 'null' })).status).toBe(403)
    expect((await t.call('POST', '/api/gate/test', { text: 'hi' }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await t.call('GET', '/api/gate', undefined, { Host: 'evil.example' })).status).toBe(403)
    expect(t.gate.overridden()).toEqual([])
    expect(t.calls).toHaveLength(0)
  })
})

describe('POST /api/gate/test (dry run)', () => {
  it('asks the decider only and shows p against the live threshold, sending nothing', async () => {
    const t = await setup()
    await t.call('PUT', '/api/gate', { threshold: 0.6 })
    t.answer(() => gemini(0.33))
    const res = await t.call('POST', '/api/gate/test', {
      senderName: 'Alice',
      text: 'Can someone look at this?',
      context: 'Bob: deploy is done\nAlice: 고마워'
    })
    expect(res.status, res.body).toBe(200)
    expect(res.json).toMatchObject({
      dryRun: true,
      shouldReply: false,
      p: 0.33,
      threshold: 0.6,
      outcome: 'skip',
      reason: 'p=0.33 < 0.60',
      error: null,
      latencyMs: 25
    })
    const input = t.calls[0]!.body.input as string
    expect(input).toContain('Can someone look at this?')
    expect(input).toContain('"senderName":"Alice"')
    expect(input).toContain('"user":"U0DRY1","bot":false,"text":"Bob: deploy is done"')
    expect(input).toContain('"user":"U0DRYRUN","bot":false,"text":"Can someone look at this?"')
    expect(t.slack.calls).toEqual([])
    expect(t.sent).toEqual([])
    expect(t.gate.decisions()).toEqual([])

    t.answer(() => gemini(0.88))
    expect((await t.call('POST', '/api/gate/test', { text: 'too soon' })).status).toBe(429)
    t.tick()
    expect((await t.call('POST', '/api/gate/test', { text: 'demo-bot please do this' })).json).toMatchObject({ shouldReply: true, outcome: 'pass' })
    t.answer(() => {
      throw new TypeError('fetch failed')
    })
    t.tick()
    expect((await t.call('POST', '/api/gate/test', { text: 'hi' })).json).toMatchObject({
      shouldReply: true,
      p: null,
      outcome: 'fail-open',
      error: 'fetch failed'
    })
  })

  it('refuses bad input, a switched-off gate and a missing decider before calling anything', async () => {
    const t = await setup()
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: 5 }, { text: 'x'.repeat(1001) }, { text: 'hi', senderName: 3 }, { text: 'hi', context: 'x'.repeat(2001) }]) {
      expect((await t.call('POST', '/api/gate/test', body)).status, JSON.stringify(body)).toBe(400)
    }
    await t.call('PUT', '/api/gate', { enabled: false })
    const disabled = await t.call('POST', '/api/gate/test', { text: 'hi' })
    expect(disabled.status).toBe(409)
    expect(disabled.json.error).toContain('switched off')
    const off = await setup(null)
    const none = await off.call('POST', '/api/gate/test', { text: 'hi' })
    expect(none.status).toBe(409)
    expect(none.json.error).toContain('GEMINI_API_KEY')
    expect(t.calls).toHaveLength(0)
    expect(off.calls).toHaveLength(0)
  })
})

describe('GET /api/gate/decisions', () => {
  it('records p, threshold, latencyMs and outcome for each judged follow-up, with filters and a summary', async () => {
    const t = await setup()
    t.answer(() => gemini(0.21))
    await t.followUp('people chatting')
    t.answer(() => gemini(0.64))
    await t.followUp('demo-bot can you check?')
    t.answer(() => json({}, 500))
    await t.followUp('hmm')
    await t.call('PUT', '/api/gate', { failOpen: false })
    await t.followUp('again')

    const all = await t.call('GET', '/api/gate/decisions')
    expect(all.json.decisions.map((d: any) => [d.outcome, d.p, d.threshold, d.latencyMs])).toEqual([
      ['fail-closed', null, 0.5, 25],
      ['fail-open', null, 0.5, 25],
      ['pass', 0.64, 0.5, 25],
      ['skip', 0.21, 0.5, 25]
    ])
    expect(all.json.decisions[2]).toMatchObject({
      channel: 'C1',
      channelName: 'general',
      senderId: 'U1',
      senderName: 'Alice',
      text: 'demo-bot can you check?',
      reason: 'p=0.64 >= 0.50'
    })
    expect(all.json.decisions[0].reason).toBe('HTTP 500')
    expect(all.json.summary).toMatchObject({ total: 4, pass: 1, skip: 1, errors: 2, passRate: 0.25, skipRate: 0.25, avgLatencyMs: 25, threshold: 0.5 })

    expect((await t.call('GET', '/api/gate/decisions?outcome=pass')).json.decisions).toHaveLength(1)
    expect((await t.call('GET', '/api/gate/decisions?outcome=skip')).json.decisions[0].p).toBe(0.21)
    expect((await t.call('GET', '/api/gate/decisions?outcome=error')).json.decisions.map((d: any) => d.outcome)).toEqual(['fail-closed', 'fail-open'])
    expect((await t.call('GET', '/api/gate/decisions?outcome=toString')).status).toBe(400)
  })

  it('keeps only the last 100 verdicts', async () => {
    const gate = new ReplyGate(geminiBase(), new Store(':memory:'))
    for (let i = 0; i < GATE_HISTORY_SIZE + 5; i++) {
      gate.record({ channel: 'C1', channelName: null, threadTs: '1.0', ts: `${i}.0`, senderId: 'U1', senderName: null, text: 'x'.repeat(400), p: 0.5, threshold: 0.5, latencyMs: 1, outcome: 'pass', reason: null })
    }
    const list = gate.decisions()
    expect(list).toHaveLength(GATE_HISTORY_SIZE)
    expect(list[0]!.ts).toBe(`${GATE_HISTORY_SIZE + 4}.0`)
    expect(list.at(-1)!.ts).toBe('5.0')
    expect(list[0]!.text.length).toBeLessThanOrEqual(160)
  })
})
