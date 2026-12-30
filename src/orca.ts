import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_ORCA_FROM } from './config.js'

/** `orca orchestration send` names the chat it landed in as `orca_session_id:<id>`; `--chat` takes the bare id. */
const SESSION_ADDRESS_PREFIX = 'orca_session_id:'
const CHAT_ID_PREFIX = 'chat:'

export type ExecResult = { stdout: string; stderr: string; code: number }
export type Exec = (file: string, args: string[]) => Promise<ExecResult>

/**
 * The caller identity an Orca terminal or agent chat leaves in the environment. The CLI prefers it
 * over --from (a chat session even refuses another --from), so the fixed sender would not hold.
 */
const CALLER_IDENTITY_ENV =
  /^ORCA_(TERMINAL_HANDLE|PANE_KEY|AGENT_PANE|AGENT_SESSION_.+|BOT_TOOLS_TOKEN|STRUCTURED_SESSION)$/

/** The connector's own secrets, which dotenv puts in process.env; the orca CLI has no use for them. */
const SECRET_ENV = /^(SLACK_(BOT|APP|USER)_TOKEN|GEMINI_API_KEY|DECISION_API_(TOKEN|URL))$/

export function orcaCliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !CALLER_IDENTITY_ENV.test(key) && !SECRET_ENV.test(key)))
}

export const execCli: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
        env: orcaCliEnv(process.env)
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ stdout: String(stdout), stderr: String(stderr), code })
      }
    )
  })

export class OrcaCliError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message)
  }
}

type JsonEnvelope = {
  ok?: boolean
  result?: unknown
  error?: { code?: string; message?: string }
}

function parseEnvelope(stdout: string, stderr: string, exitCode: number): JsonEnvelope {
  const text = stdout.trim()
  let parsed: JsonEnvelope | undefined
  try {
    parsed = text ? (JSON.parse(text) as JsonEnvelope) : undefined
  } catch {
    parsed = undefined
  }
  if (!parsed) {
    throw new OrcaCliError(
      `orca printed no JSON (exit ${exitCode}): ${(stderr || stdout).trim().slice(0, 500)}`
    )
  }
  if (parsed.ok === false || exitCode !== 0) {
    throw new OrcaCliError(
      parsed.error?.message ?? `orca exited ${exitCode}: ${stderr.trim().slice(0, 500)}`,
      parsed.error?.code
    )
  }
  return parsed
}

export function normalizeChatId(id: string): string {
  if (id.startsWith(SESSION_ADDRESS_PREFIX)) {
    return id.slice(SESSION_ADDRESS_PREFIX.length)
  }
  return id.startsWith(CHAT_ID_PREFIX) ? id.slice(CHAT_ID_PREFIX.length) : id
}

export type SendReceipt = { messageId: string | null; chatId: string | null }

/**
 * `send --json --full` prints `{ id, ok, result: { message: { id, to_handle, ... } } }`, where a
 * bot request's `to_handle` is the chat it landed in. Without --full it prints
 * `{ ok, result: { messageId, next? } }`, which names no chat.
 */
export function parseSendOutput(stdout: string, stderr = '', exitCode = 0): SendReceipt {
  const result = parseEnvelope(stdout, stderr, exitCode).result as
    | {
        message?: { id?: unknown; to_handle?: unknown }
        messageId?: unknown
        recorded?: unknown
        next?: unknown
      }
    | undefined
  if (result?.recorded) {
    throw new OrcaCliError('orca recorded this as a status instead of sending it')
  }
  const message = result?.message
  const messageId =
    typeof message?.id === 'string'
      ? message.id
      : typeof result?.messageId === 'string'
        ? result.messageId
        : null
  if (!messageId) {
    const next = typeof result?.next === 'string' ? `: ${result.next}` : ''
    throw new OrcaCliError(`orca sent nothing${next}`)
  }
  const toHandle = typeof message?.to_handle === 'string' ? message.to_handle : null
  const chatId = toHandle?.startsWith(SESSION_ADDRESS_PREFIX) ? normalizeChatId(toHandle) : null
  return { messageId, chatId }
}

export type BotChat = {
  id: string
  title: string | null
  lastActivityAt: number
  home: boolean
  closed: boolean
}

/** `orca bot chats --bot <name> --json`: `{ id, ok, result: { bot, chats: [{ id, title, ... }] } }`. */
export function parseBotChats(stdout: string, stderr = '', exitCode = 0): BotChat[] {
  const result = parseEnvelope(stdout, stderr, exitCode).result as { chats?: unknown } | undefined
  if (!Array.isArray(result?.chats)) {
    throw new OrcaCliError('orca bot chats printed no chats list')
  }
  return result.chats.flatMap((row: Record<string, unknown>) =>
    typeof row?.id === 'string'
      ? [
          {
            id: normalizeChatId(row.id),
            title: typeof row.title === 'string' ? row.title : null,
            lastActivityAt: typeof row.lastActivityAt === 'number' ? row.lastActivityAt : 0,
            home: row.home === true,
            closed: row.closed === true
          }
        ]
      : []
  )
}

/** The chat `--chat new` made: its title is built from the subject (maybe prefixed and cut short). */
export function pickNewChat(chats: BotChat[], subject: string, sentAt: number): string | null {
  const match = chats
    .filter(
      (chat) =>
        !chat.home &&
        !chat.closed &&
        chat.title?.includes(subject) &&
        chat.lastActivityAt >= sentAt - 60_000
    )
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]
  return match?.id ?? null
}

export type SendToBot = {
  body: string
  /** null starts a new chat with `--chat new`. */
  chatId: string | null
}

/**
 * Other accounts on this computer can read a command line, and Orca's CLI takes the subject only there. So it
 * holds nothing from Slack; the random part finds the new chat in `orca bot chats`.
 */
function newSubject(): string {
  return `Slack message ${randomBytes(6).toString('hex')}`
}

export class OrcaClient {
  constructor(
    private readonly cli: string,
    private readonly botName: string,
    private readonly exec: Exec = execCli,
    private readonly now: () => number = Date.now,
    /** Fixed sender name (`--from`); the bot's answers to it collect in Orca under that name. */
    private readonly from: string = DEFAULT_ORCA_FROM
  ) {}

  async sendToBot(request: SendToBot): Promise<SendReceipt> {
    const dir = await mkdtemp(join(tmpdir(), 'orca-slack-body-'))
    const bodyFile = join(dir, 'body.md')
    const subject = newSubject()
    try {
      await writeFile(bodyFile, request.body, { encoding: 'utf8', mode: 0o600 })
      const sentAt = this.now()
      const args = [
        'orchestration',
        'send',
        '--to',
        `bot:${this.botName}`,
        '--chat',
        request.chatId ?? 'new',
        '--type',
        'question',
        '--subject',
        subject,
        '--body-file',
        bodyFile,
        '--json',
        '--full',
        '--from',
        this.from
      ]
      const out = await this.exec(this.cli, args)
      const receipt = parseSendOutput(out.stdout, out.stderr, out.code)
      if (request.chatId) {
        return { ...receipt, chatId: receipt.chatId ?? request.chatId }
      }
      if (receipt.chatId) {
        return receipt
      }
      return { ...receipt, chatId: await this.findNewChat(subject, sentAt) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  async listChats(): Promise<BotChat[]> {
    const out = await this.exec(this.cli, ['bot', 'chats', '--bot', this.botName, '--json'])
    return parseBotChats(out.stdout, out.stderr, out.code)
  }

  private async findNewChat(subject: string, sentAt: number): Promise<string | null> {
    try {
      return pickNewChat(await this.listChats(), subject, sentAt)
    } catch {
      return null
    }
  }
}
