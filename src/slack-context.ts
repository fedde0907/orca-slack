import { paginate, SlackApiError, sleep as realSleep, type SlackCall, type SlackResult } from './slack-web.js'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export type FileLimits = {
  /** Where slack_download_file saves when no out_path is given; relative out_paths resolve here too. */
  downloadDir: string
  /** Folders a download may be written into (downloadDir is always one). */
  downloadRoots: string[]
  /** Folders slack_attach and slack_reply may read from. */
  attachRoots: string[]
  /** Folders that hold bot homes; nothing in them is uploaded or written by a download, whatever the roots say. */
  botRoots: string[]
  /** Files that are never uploaded or replaced, whatever the roots say and whatever name they go by (.env, database, dashboard key). */
  protectedFiles: string[]
  maxDownloadBytes: number
  maxAttachBytes: number
}

export type SlackContextOptions = {
  call: SlackCall
  /** search.messages with SLACK_USER_TOKEN when set; the bot-token scan is used otherwise. */
  userCall?: SlackCall | null
  fetch?: Fetch
  files: FileLimits
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  cacheMs?: number
}

export type Identity = { userId: string; botId: string | null; teamUrl: string | null }

export type Conversation = {
  id: string
  name: string
  isPrivate: boolean
  isMember: boolean
  topic: string
  purpose: string
}

export type Member = {
  id: string
  name: string
  displayName: string
  realName: string
  email: string
  isBot: boolean
  deleted: boolean
}

/** A message address taken from a channel id, #name, Slack link or user. */
export type Target = {
  channel: string
  /** The message a link points at. */
  ts?: string
  /** The thread the linked message belongs to (link `thread_ts`). */
  threadTs?: string
  /** True when the input named a person and the channel is the bot's DM with them. */
  dm: boolean
}

type Cached<T> = { at: number; value: T }

const CHANNEL_ID = /^[CGD][A-Z0-9]+$/
const USER_ID = /^[UW][A-Z0-9]+$/

export function toConversation(raw: SlackResult): Conversation {
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    isPrivate: Boolean(raw.is_private ?? raw.is_group ?? false),
    isMember: Boolean(raw.is_member ?? raw.is_im ?? false),
    topic: String(raw.topic?.value ?? ''),
    purpose: String(raw.purpose?.value ?? '')
  }
}

function toMember(raw: SlackResult): Member {
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    displayName: String(raw.profile?.display_name ?? ''),
    realName: String(raw.profile?.real_name ?? raw.real_name ?? ''),
    email: String(raw.profile?.email ?? ''),
    isBot: Boolean(raw.is_bot) || raw.id === 'USLACKBOT',
    deleted: Boolean(raw.deleted)
  }
}

/** "1700000000.123456" from the `p1700000000123456` part of a Slack link. */
function linkTs(p: string): string {
  return `${p.slice(0, -6)}.${p.slice(-6)}`
}

/** Reads https://<team>.slack.com/archives/<C>/p<ts>?thread_ts=..; null if it is not a Slack message link. */
export function parseSlackUrl(input: string): { channel: string; ts?: string; threadTs?: string } | null {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !(url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com'))) {
    return null
  }
  const match = /\/archives\/([CGD][A-Z0-9]+)(?:\/p(\d{7,}))?\/?$/.exec(url.pathname)
  if (!match) {
    return null
  }
  const threadTs = url.searchParams.get('thread_ts') ?? undefined
  return {
    channel: match[1]!,
    ...(match[2] ? { ts: linkTs(match[2]) } : {}),
    ...(threadTs && /^\d+\.\d+$/.test(threadTs) ? { threadTs } : {})
  }
}

/** Shared caches and lookups for every MCP tool: identity, channels, members, names, targets. */
export class SlackContext {
  readonly call: SlackCall
  readonly userCall: SlackCall | null
  readonly fetch: Fetch
  readonly files: FileLimits
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  private readonly cacheMs: number
  private identityCache: Identity | null = null
  private channelCache: Cached<Conversation[]> | null = null
  private memberCache: Cached<Member[]> | null = null
  private readonly names = new Map<string, string | null>()

  constructor(options: SlackContextOptions) {
    this.call = options.call
    this.userCall = options.userCall ?? null
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init))
    this.files = options.files
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? realSleep
    this.cacheMs = options.cacheMs ?? 5 * 60_000
  }

  async identity(): Promise<Identity> {
    if (!this.identityCache) {
      const res = await this.call('auth.test', {})
      this.identityCache = {
        userId: String(res.user_id),
        botId: res.bot_id ? String(res.bot_id) : null,
        teamUrl: typeof res.url === 'string' ? res.url : null
      }
    }
    return this.identityCache
  }

  /** Public channels and the private ones the bot is in, archived left out. */
  async channels(): Promise<Conversation[]> {
    if (this.channelCache && this.now() - this.channelCache.at < this.cacheMs) {
      return this.channelCache.value
    }
    const raw = await paginate(
      this.call,
      'conversations.list',
      { types: 'public_channel,private_channel', exclude_archived: true, limit: 1000 },
      'channels'
    )
    const value = raw.map(toConversation)
    this.channelCache = { at: this.now(), value }
    for (const channel of value) {
      this.names.set(`c:${channel.id}`, channel.name)
    }
    return value
  }

  async members(): Promise<Member[]> {
    if (this.memberCache && this.now() - this.memberCache.at < this.cacheMs) {
      return this.memberCache.value
    }
    const raw = await paginate(this.call, 'users.list', { limit: 200 }, 'members', 50)
    const value = raw.map(toMember).filter((member) => !member.deleted)
    this.memberCache = { at: this.now(), value }
    for (const member of value) {
      this.names.set(`u:${member.id}`, member.displayName || member.realName || member.name)
    }
    return value
  }

  /** users.info, cached; null when Slack refuses. */
  async userName(userId: string): Promise<string | null> {
    const key = `u:${userId}`
    if (!this.names.has(key)) {
      const res = await this.call('users.info', { user: userId }).catch(() => null)
      const user = res?.user
      this.names.set(key, user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || null)
    }
    return this.names.get(key) ?? null
  }

  async botName(botId: string): Promise<string | null> {
    const key = `b:${botId}`
    if (!this.names.has(key)) {
      const res = await this.call('bots.info', { bot: botId }).catch(() => null)
      this.names.set(key, res?.bot?.name ?? null)
    }
    return this.names.get(key) ?? null
  }

  async channelName(channelId: string): Promise<string | null> {
    const key = `c:${channelId}`
    if (!this.names.has(key)) {
      const res = await this.call('conversations.info', { channel: channelId }).catch(() => null)
      this.names.set(key, res?.channel?.name ?? null)
    }
    return this.names.get(key) ?? null
  }

  /** The author shown for a message: username on bot posts, else the user's or bot's name, else the id. */
  async authorOf(message: SlackResult): Promise<string> {
    if (message.user) {
      return (await this.userName(String(message.user))) ?? String(message.user)
    }
    if (message.username) {
      return String(message.username)
    }
    if (message.bot_id) {
      return (await this.botName(String(message.bot_id))) ?? String(message.bot_id)
    }
    return 'unknown'
  }

  async permalink(channel: string, ts: string, threadTs?: string): Promise<string | null> {
    const team = (await this.identity().catch(() => null))?.teamUrl
    if (!team) {
      return null
    }
    const base = team.endsWith('/') ? team : `${team}/`
    const query = threadTs && threadTs !== ts ? `?thread_ts=${threadTs}&cid=${channel}` : ''
    return `${base}archives/${channel}/p${ts.replace('.', '')}${query}`
  }

  /** A user from U.../W..., @name, display name or real name (exact, case-insensitive). */
  async resolveUser(input: string): Promise<Member> {
    const text = input.trim().replace(/^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/, '$1')
    const members = await this.members()
    if (USER_ID.test(text)) {
      const found = members.find((member) => member.id === text)
      return found ?? { id: text, name: text, displayName: '', realName: '', email: '', isBot: false, deleted: false }
    }
    const wanted = text.replace(/^@/, '').toLowerCase()
    const hits = members.filter((member) =>
      [member.name, member.displayName, member.realName].some((name) => name && name.toLowerCase() === wanted)
    )
    if (hits.length === 1) {
      return hits[0]!
    }
    if (hits.length > 1) {
      throw new Error(`"${input}" matches ${hits.length} people (${hits.map((m) => `${m.id} @${m.name}`).join(', ')}); use the user id`)
    }
    throw new Error(`No Slack user named "${input}"; try slack_find_user`)
  }

  /** A channel from C/G/D id, #name, <#C..> or Slack link (no users). */
  async resolveChannel(input: string): Promise<Target> {
    const text = input.trim()
    const mention = /^<#([CG][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(text)
    if (mention) {
      return { channel: mention[1]!, dm: false }
    }
    if (/^https?:\/\//i.test(text)) {
      const link = parseSlackUrl(text)
      if (!link) {
        throw new Error('Not a Slack message link; expected https://<team>.slack.com/archives/<channel>/p<ts>')
      }
      return { ...link, dm: false }
    }
    if (CHANNEL_ID.test(text)) {
      return { channel: text, dm: false }
    }
    if (text.startsWith('@') || USER_ID.test(text)) {
      throw new Error(`"${input}" is a person; this tool needs a channel`)
    }
    const name = text.replace(/^#/, '').toLowerCase()
    if (!name) {
      throw new Error('Give a channel id, #channel-name or Slack link')
    }
    const found = (await this.channels()).find((channel) => channel.name.toLowerCase() === name)
    if (!found) {
      throw new Error(`No channel named #${name} that the bot can see (private channels need the bot invited); try slack_find_channels`)
    }
    return { channel: found.id, dm: false }
  }

  /** Like resolveChannel, but @name, U... or <@U..> opens (or reuses) the bot's DM with that person. */
  async resolveTarget(input: string): Promise<Target> {
    const text = input.trim()
    if (text.startsWith('@') || USER_ID.test(text) || /^<@[UW]/.test(text)) {
      const user = await this.resolveUser(text)
      const res = await this.call('conversations.open', { users: user.id })
      const channel = res.channel?.id
      if (!channel) {
        throw new SlackApiError('Slack did not return a DM channel', 'no_channel', 'conversations.open')
      }
      return { channel: String(channel), dm: true }
    }
    return this.resolveChannel(text)
  }
}

/** A message ts as Slack writes it, e.g. 1700000000.123456. */
export function checkTs(value: string, name: string): string {
  const text = value.trim()
  if (!/^\d+\.\d+$/.test(text)) {
    throw new Error(`${name} must be a Slack ts such as 1700000000.123456, got "${value}"`)
  }
  return text
}
