import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Language } from './messages.js'
import { isSelfId, type SelfIdentity, type Whitelist } from './allow.js'
import { dashboardPage } from './dashboard-page.js'
import { askDecision, type DecisionRequest, type FetchLike, type RecentMessage } from './decision.js'
import type { EventLog } from './events.js'
import { GateSettingsError, outcomeOf, type GateOutcome, type ReplyGate } from './gate.js'
import type { DirectoryUser, SlackApi } from './slack-api.js'
import type { Store, WhitelistType } from './store.js'
import { slackLeaveThread } from './tools.js'

export type DashboardDeps = {
  store: Store
  events: EventLog
  /** The .env lists; shown as fixed, never removable here. */
  envWhitelist: Whitelist
  self: SelfIdentity
  bot: { name: string | null; teamName: string | null; teamUrl: string | null; orcaBotName: string }
  gate: ReplyGate
  /** Every /api request must carry it: 127.0.0.1 is open to the other accounts on this computer. */
  key: string
  language?: Language
  /** Used by the dry run only; tests pass a fake so nothing real is called. */
  decisionFetch?: FetchLike
  slack: SlackApi
  log?: (message: string, error?: unknown) => void
  now?: () => number
}

const TYPES: readonly WhitelistType[] = ['user', 'bot', 'app']
const ID_PATTERN: Record<WhitelistType, RegExp> = {
  user: /^[UW][A-Z0-9]{2,20}$/,
  bot: /^B[A-Z0-9]{2,20}$/,
  app: /^A[A-Z0-9]{2,20}$/
}
const CHANNEL_PATTERN = /^[CDG][A-Z0-9]{2,20}$/
const TS_PATTERN = /^\d{1,12}\.\d{1,9}$/
const LABEL_MAX = 80
const BODY_MAX = 16 * 1024
const DRY_TEXT_MAX = 1000
const DRY_CONTEXT_MAX = 2000
const DRY_NAME_MAX = 80
const DRY_TIMEOUT_MAX_MS = 10_000
const DRY_GAP_MS = 1_000
const OUTCOME_FILTERS: Record<string, readonly GateOutcome[] | null> = {
  all: null,
  pass: ['pass'],
  skip: ['skip'],
  error: ['fail-open', 'fail-closed']
}
const NAME_TIMEOUT_MS = 2_000
const DIRECTORY_TTL_MS = 5 * 60 * 1000
const DIRECTORY_FAILURE_TTL_MS = 60 * 1000
const DIRECTORY_LIMIT = 50

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

function envList(list: Whitelist, type: WhitelistType): ReadonlySet<string> {
  return type === 'user' ? list.userIds : type === 'bot' ? list.botIds : list.appIds
}

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), NAME_TIMEOUT_MS)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(fallback)
      }
    )
  })
}

function slackErrorCode(error: unknown): string {
  const code = (error as { data?: { error?: unknown } })?.data?.error
  return typeof code === 'string' ? code : 'request_failed'
}

function cleanLabel(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null
  }
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'label must be a string')
  }
  const label = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (label.length > LABEL_MAX) {
    throw new HttpError(400, `label is longer than ${LABEL_MAX} characters`)
  }
  return label || null
}

function parseEntry(body: Record<string, unknown>): { type: WhitelistType; id: string } {
  const type = body.type
  if (typeof type !== 'string' || !TYPES.includes(type as WhitelistType)) {
    throw new HttpError(400, 'type must be user, bot or app')
  }
  const id = typeof body.id === 'string' ? body.id.trim().toUpperCase() : ''
  if (!ID_PATTERN[type as WhitelistType].test(id)) {
    const prefix = type === 'user' ? 'U (or W)' : type === 'bot' ? 'B' : 'A'
    throw new HttpError(400, `a ${type} id starts with ${prefix} followed by letters and digits`)
  }
  return { type: type as WhitelistType, id }
}

/** Only this machine's browser at this port: blocks DNS rebinding (Host) and other sites (Origin). */
function checkRequest(req: IncomingMessage): void {
  const port = req.socket.localPort
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
  if (!hosts.has((req.headers.host ?? '').toLowerCase())) {
    throw new HttpError(403, 'wrong Host header')
  }
  // Even a GET from another site would spend the bot token's Slack rate limit on users.list.
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'cross-site request refused')
  }
  const method = req.method ?? 'GET'
  if (method === 'GET' || method === 'HEAD') {
    return
  }
  const origin = req.headers.origin
  if (origin !== undefined && ![...hosts].some((host) => origin.toLowerCase() === `http://${host}`)) {
    throw new HttpError(403, 'cross-origin request refused')
  }
  // A form or a simple cross-site fetch cannot send JSON without a preflight this server never answers.
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'send application/json')
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > BODY_MAX) {
      throw new HttpError(413, 'request body too large')
    }
    chunks.push(chunk as Buffer)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new HttpError(400, 'body is not valid JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'body must be a JSON object')
  }
  return value as Record<string, unknown>
}

const sha256 = (text: string) => createHash('sha256').update(text).digest()

function checkKey(req: IncomingMessage, key: string): void {
  const given = req.headers['x-orca-slack-key']
  if (typeof given !== 'string' || !timingSafeEqual(sha256(given), sha256(key))) {
    throw new HttpError(401, 'open the dashboard with the link that npm run dashboard prints')
  }
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin'
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

export function createDashboardHandler(deps: DashboardDeps) {
  const now = deps.now ?? Date.now
  let directory: { at: number; users: DirectoryUser[] } | null = null
  let directoryFailure: { at: number; code: string } | null = null
  const page = dashboardPage(deps.language)

  const userName = (id: string) => withTimeout(deps.slack.userName(id), null)
  const channelName = (id: string) => withTimeout(deps.slack.channelName(id), null)

  async function loadDirectory(): Promise<DirectoryUser[]> {
    if (!deps.slack.listUsers) {
      throw new HttpError(503, 'not_supported')
    }
    if (directory && now() - directory.at < DIRECTORY_TTL_MS) {
      return directory.users
    }
    if (directoryFailure && now() - directoryFailure.at < DIRECTORY_FAILURE_TTL_MS) {
      throw new HttpError(503, directoryFailure.code)
    }
    try {
      directory = { at: now(), users: await deps.slack.listUsers() }
      directoryFailure = null
      return directory.users
    } catch (error) {
      deps.log?.('users.list failed', error)
      directoryFailure = { at: now(), code: slackErrorCode(error) }
      throw new HttpError(503, directoryFailure.code)
    }
  }

  function lastDecision() {
    const entry = deps.events.lastDecision()
    return entry ? { at: entry.at, result: entry.result, reason: entry.reason } : null
  }

  function status() {
    const gate = deps.gate
    const settings = gate.settings()
    const envCount = TYPES.reduce((sum, type) => sum + envList(deps.envWhitelist, type).size, 0)
    return {
      bot: {
        name: deps.bot.name,
        userId: deps.self.userId ?? null,
        botId: deps.self.botId ?? null,
        appId: deps.self.appId ?? null,
        team: deps.bot.teamName,
        orcaBot: deps.bot.orcaBotName
      },
      replyGate: gate.available()
        ? {
            mode: gate.mode,
            enabled: settings.enabled,
            model: gate.model,
            threshold: gate.mode === 'gemini' ? settings.threshold : null,
            timeoutMs: gate.timeoutMs,
            failOpen: settings.failOpen,
            last: lastDecision()
          }
        : { mode: 'off', enabled: false, model: null, threshold: null, timeoutMs: null, failOpen: null, last: null },
      threads: { participating: deps.store.participatingThreads().length },
      whitelist: { env: envCount, dashboard: deps.store.listWhitelist().length }
    }
  }

  function gateState() {
    const gate = deps.gate
    return {
      mode: gate.mode,
      available: gate.available(),
      model: gate.model,
      timeoutMs: gate.timeoutMs,
      botName: deps.bot.orcaBotName,
      settings: gate.settings(),
      defaults: gate.defaults(),
      overridden: gate.overridden(),
      summary: gate.summary()
    }
  }

  function updateGate(body: Record<string, unknown>) {
    try {
      deps.gate.update(body, now())
    } catch (error) {
      if (error instanceof GateSettingsError) {
        throw new HttpError(error.status, error.message)
      }
      throw error
    }
    deps.log?.(`reply gate settings changed in the dashboard: ${deps.gate.describe()}`)
    return { ok: true, ...gateState() }
  }

  function resetGate() {
    deps.gate.reset()
    deps.log?.(`reply gate settings reset to .env: ${deps.gate.describe()}`)
    return { ok: true, ...gateState() }
  }

  function gateDecisions(filter: string | null) {
    const key = filter ?? 'all'
    if (!Object.hasOwn(OUTCOME_FILTERS, key)) {
      throw new HttpError(400, 'outcome must be all, pass, skip or error')
    }
    const wanted = OUTCOME_FILTERS[key] ?? null
    const all = deps.gate.decisions()
    return {
      outcome: key,
      decisions: wanted ? all.filter((r) => wanted.includes(r.outcome)) : all,
      summary: deps.gate.summary()
    }
  }

  function dryString(body: Record<string, unknown>, key: string, max: number, required: boolean): string {
    const value = body[key]
    if (value === undefined || value === null || (value === '' && !required)) {
      if (required) {
        throw new HttpError(400, `${key} is required`)
      }
      return ''
    }
    if (typeof value !== 'string') {
      throw new HttpError(400, `${key} must be a string`)
    }
    const text = value.replace(/\r\n?/g, '\n').trim()
    if (required && !text) {
      throw new HttpError(400, `${key} must not be empty`)
    }
    if (text.length > max) {
      throw new HttpError(400, `${key} is longer than ${max} characters`)
    }
    return text
  }

  /** `name: text` per line; speakers get placeholder ids like live traffic, and the name goes in front of the text. */
  function contextMessages(context: string): RecentMessage[] {
    const speakers: string[] = []
    const speakerIndex = (name: string) => {
      if (!speakers.includes(name)) speakers.push(name)
      return speakers.indexOf(name) + 1
    }
    return context
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-20)
      .map((line, i) => {
        const match = /^([^:]{1,40}):\s*(.*)$/.exec(line)
        const speaker = match ? match[1]!.trim() : null
        return {
          ts: `${i + 1}.000000`,
          user: speaker ? `U0DRY${speakerIndex(speaker)}` : null,
          bot: false,
          text: (speaker ? `${speaker}: ${match![2]}` : line).slice(0, 500)
        }
      })
  }

  let dryRunBusy = false
  let dryRunAt = -Infinity
  async function dryRun(body: Record<string, unknown>) {
    const senderName = dryString(body, 'senderName', DRY_NAME_MAX, false)
    const text = dryString(body, 'text', DRY_TEXT_MAX, true)
    const context = dryString(body, 'context', DRY_CONTEXT_MAX, false)
    const gate = deps.gate
    if (!gate.available()) {
      throw new HttpError(409, 'the reply gate is off: no GEMINI_API_KEY or DECISION_API_URL is configured')
    }
    const config = gate.config()
    if (!config) {
      throw new HttpError(409, 'the reply gate is switched off; turn it on to run a test')
    }
    if (dryRunBusy) {
      throw new HttpError(429, 'a test is already running')
    }
    if (now() - dryRunAt < DRY_GAP_MS) {
      throw new HttpError(429, 'wait a second between tests')
    }
    const recentMessages = contextMessages(context)
    const messageTs = `${recentMessages.length + 1}.000000`
    // conversations.replies includes the new message itself, so the live request does too.
    recentMessages.push({ ts: messageTs, user: 'U0DRYRUN', bot: false, text: text.slice(0, 500) })
    const request: DecisionRequest = {
      botName: deps.bot.orcaBotName,
      botUserId: deps.self.userId ?? null,
      channelId: 'C0DRYRUN',
      channelName: 'dry-run',
      threadTs: '1.000000',
      messageTs,
      senderId: 'U0DRYRUN',
      ...(senderName ? { senderName } : {}),
      isBot: false,
      text,
      recentMessages
    }
    dryRunBusy = true
    const started = now()
    dryRunAt = started
    try {
      // A dry run never waits forever, even with DECISION_API_TIMEOUT_MS=0.
      const timeoutMs = Math.min(config.timeoutMs || DRY_TIMEOUT_MAX_MS, DRY_TIMEOUT_MAX_MS)
      const result = await askDecision({ ...config, timeoutMs }, request, deps.decisionFetch)
      const latencyMs = Math.max(0, Math.round(now() - started))
      return {
        ok: true,
        dryRun: true,
        mode: config.kind,
        shouldReply: result.shouldReply,
        p: result.error ? null : (result.probability ?? null),
        threshold: config.kind === 'gemini' ? config.threshold : null,
        outcome: outcomeOf(result, config.failOpen),
        reason: result.reason ?? null,
        error: result.error ?? null,
        latencyMs
      }
    } finally {
      dryRunBusy = false
    }
  }

  async function whitelist() {
    const rows = deps.store.listWhitelist()
    const entries: {
      type: WhitelistType
      id: string
      label: string | null
      source: 'env' | 'dashboard'
      addedAt: number | null
    }[] = []
    for (const type of TYPES) {
      for (const id of envList(deps.envWhitelist, type)) {
        const row = rows.find((r) => r.type === type && r.id === id)
        entries.push({ type, id, label: row?.label ?? null, source: 'env', addedAt: null })
      }
    }
    for (const row of rows) {
      if (!envList(deps.envWhitelist, row.type).has(row.id)) {
        entries.push({ type: row.type, id: row.id, label: row.label, source: 'dashboard', addedAt: row.added_at })
      }
    }
    const named = await Promise.all(
      entries.map(async (entry) => ({
        ...entry,
        name: entry.type === 'user' ? await userName(entry.id) : null,
        self: isSelfId(entry.id, deps.self)
      }))
    )
    return { entries: named }
  }

  /** bots.info may have failed at start; the directory also names the bot's own app. */
  function isSelf(id: string): boolean {
    return (
      isSelfId(id, deps.self) ||
      Boolean(
        directory?.users.some(
          (user) => user.appId === id && ((deps.self.botId && user.botId === deps.self.botId) || user.id === deps.self.userId)
        )
      )
    )
  }

  function addEntry(body: Record<string, unknown>) {
    const { type, id } = parseEntry(body)
    const label = cleanLabel(body.label)
    if (isSelf(id)) {
      throw new HttpError(400, 'that is this bot itself; it never answers its own messages')
    }
    if (envList(deps.envWhitelist, type).has(id)) {
      throw new HttpError(409, 'already allowed by .env')
    }
    const added = deps.store.addWhitelist(type, id, label, now())
    return { ok: true, added, entry: { type, id, label } }
  }

  function removeEntry(body: Record<string, unknown>) {
    const { type, id } = parseEntry(body)
    if (envList(deps.envWhitelist, type).has(id)) {
      throw new HttpError(409, 'set in .env; remove it there and restart')
    }
    if (!deps.store.removeWhitelist(type, id)) {
      throw new HttpError(404, 'not on the dashboard list')
    }
    return { ok: true }
  }

  async function search(query: string) {
    const users = await loadDirectory()
    const q = query.trim().toLowerCase()
    const listedUsers = new Set([...envList(deps.envWhitelist, 'user'), ...deps.store.whitelistIds('user')])
    const listedApps = new Set([...envList(deps.envWhitelist, 'app'), ...deps.store.whitelistIds('app')])
    const matches = users.filter(
      (user) =>
        !isSelfId(user.id, deps.self) &&
        (!q ||
          [user.id, user.name, user.realName, user.displayName].some((v) => v?.toLowerCase().includes(q)))
    )
    return {
      available: true,
      total: matches.length,
      users: matches.slice(0, DIRECTORY_LIMIT).map((user) => ({
        ...user,
        listed: listedUsers.has(user.id),
        appListed: Boolean(user.appId && listedApps.has(user.appId))
      }))
    }
  }

  function permalink(channel: string, ts: string): string | null {
    const base = deps.bot.teamUrl
    if (!base || !/^https:\/\/[a-z0-9.-]+\.slack\.com\/$/i.test(base)) {
      return null
    }
    return `${base}archives/${channel}/p${ts.replace('.', '')}`
  }

  async function threads() {
    const rows = deps.store.participatingThreads()
    return {
      threads: await Promise.all(
        rows.map(async (row) => ({
          channel: row.channel_id,
          channelName: row.channel_id.startsWith('D') ? null : await channelName(row.channel_id),
          threadTs: row.thread_ts,
          chatId: row.orca_chat_id,
          updatedAt: row.updated_at,
          link: permalink(row.channel_id, row.thread_ts)
        }))
      )
    }
  }

  async function leave(body: Record<string, unknown>) {
    const channel = typeof body.channel === 'string' ? body.channel.trim() : ''
    const threadTs = typeof body.threadTs === 'string' ? body.threadTs.trim() : ''
    if (!CHANNEL_PATTERN.test(channel) || !TS_PATTERN.test(threadTs)) {
      throw new HttpError(400, 'give channel (C..., D... or G...) and threadTs (1234.5678)')
    }
    if (!deps.store.isParticipating(channel, threadTs)) {
      throw new HttpError(404, 'the bot is not following that thread')
    }
    await slackLeaveThread({ slack: deps.slack, store: deps.store }, { channel, thread_ts: threadTs })
    return { ok: true }
  }

  async function events(limitRaw: string | null) {
    const limit = Math.min(Math.max(Number.parseInt(limitRaw ?? '', 10) || 50, 1), 50)
    const recent = deps.events.recent(limit)
    return {
      events: await Promise.all(
        recent.map(async (entry) => ({
          ...entry,
          senderName: /^[UW]/.test(entry.senderId) ? ((await userName(entry.senderId)) ?? entry.postedName) : entry.postedName,
          channelName: entry.channel.startsWith('D') ? null : await channelName(entry.channel)
        }))
      )
    }
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      checkRequest(req)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = `${req.method} ${url.pathname}`
      if (url.pathname.startsWith('/api/')) {
        checkKey(req, deps.key)
      }
      switch (route) {
        case 'GET /':
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': page.csp
          })
          res.end(page.html)
          return
        case 'GET /favicon.ico':
          res.writeHead(204, SECURITY_HEADERS)
          res.end()
          return
        case 'GET /api/status':
          return sendJson(res, 200, status())
        case 'GET /api/whitelist':
          return sendJson(res, 200, await whitelist())
        case 'POST /api/whitelist':
          return sendJson(res, 200, addEntry(await readJson(req)))
        case 'DELETE /api/whitelist':
          return sendJson(res, 200, removeEntry(await readJson(req)))
        case 'GET /api/directory':
          return sendJson(res, 200, await search(url.searchParams.get('q') ?? ''))
        case 'GET /api/threads':
          return sendJson(res, 200, await threads())
        case 'POST /api/threads/leave':
          return sendJson(res, 200, await leave(await readJson(req)))
        case 'GET /api/gate':
          return sendJson(res, 200, gateState())
        case 'PUT /api/gate':
          return sendJson(res, 200, updateGate(await readJson(req)))
        case 'POST /api/gate/reset':
          return sendJson(res, 200, resetGate())
        case 'GET /api/gate/decisions':
          return sendJson(res, 200, gateDecisions(url.searchParams.get('outcome')))
        case 'POST /api/gate/test':
          return sendJson(res, 200, await dryRun(await readJson(req)))
        case 'GET /api/events':
          return sendJson(res, 200, await events(url.searchParams.get('limit')))
        default:
          throw new HttpError(404, 'not found')
      }
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { ok: false, error: error.message })
      }
      deps.log?.('dashboard request failed', error)
      return sendJson(res, 500, { ok: false, error: 'internal error' })
    }
  }
}

/** Serves the dashboard on 127.0.0.1 only; never another interface. */
export function startDashboard(deps: DashboardDeps, port: number): Promise<Server> {
  const handler = createDashboardHandler(deps)
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server)
    })
  })
}

export function serverPort(server: Server): number {
  return (server.address() as AddressInfo).port
}
