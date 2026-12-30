import { checkTs, type SlackContext } from './slack-context.js'
import type { SlackResult } from './slack-web.js'

export type FileSummary = { id: string | null; name: string; mimetype: string | null; size: number | null }

export type MessageView = {
  ts: string
  thread_ts: string | null
  user: string | null
  bot: boolean
  author: string
  text: string
  reply_count: number
  /** File names, as before; file_info has the ids for slack_download_file. */
  files: string[]
  file_info: FileSummary[]
  reactions: { name: string; count: number }[]
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = Math.trunc(value ?? fallback)
  return Math.min(Math.max(Number.isFinite(n) ? n : fallback, min), max)
}

export function fileSummaries(message: SlackResult): FileSummary[] {
  return ((message.files as SlackResult[] | undefined) ?? []).map((file) => ({
    id: file.id ? String(file.id) : null,
    name: String(file.name ?? file.title ?? 'file'),
    mimetype: file.mimetype ? String(file.mimetype) : null,
    size: typeof file.size === 'number' ? file.size : null
  }))
}

export async function viewMessage(ctx: SlackContext, message: SlackResult): Promise<MessageView> {
  return {
    ts: String(message.ts),
    thread_ts: message.thread_ts ? String(message.thread_ts) : null,
    user: message.user ? String(message.user) : null,
    bot: Boolean(message.bot_id),
    author: await ctx.authorOf(message),
    text: String(message.text ?? ''),
    reply_count: Number(message.reply_count ?? 0),
    files: fileSummaries(message).map((file) => file.name),
    file_info: fileSummaries(message),
    reactions: ((message.reactions as SlackResult[] | undefined) ?? []).map((reaction) => ({
      name: String(reaction.name),
      count: Number(reaction.count ?? 0)
    }))
  }
}

export async function slackFindChannels(
  ctx: SlackContext,
  args: { query?: string; joined_only?: boolean; limit?: number }
) {
  const query = (args.query ?? '').trim().replace(/^#/, '').toLowerCase()
  const limit = clampInt(args.limit, 50, 1, 500)
  const all = await ctx.channels()
  const hits = all.filter(
    (channel) => (!query || channel.name.toLowerCase().includes(query)) && (!args.joined_only || channel.isMember)
  )
  return {
    total: hits.length,
    channels: hits.slice(0, limit).map((channel) => ({
      id: channel.id,
      name: channel.name,
      is_private: channel.isPrivate,
      is_member: channel.isMember,
      topic: channel.topic,
      purpose: channel.purpose
    }))
  }
}

export async function slackFindUser(ctx: SlackContext, args: { query: string; limit?: number }) {
  const query = args.query.trim().replace(/^@/, '').toLowerCase()
  if (!query) {
    throw new Error('Give a name, @handle, email or user id to look for')
  }
  const limit = clampInt(args.limit, 20, 1, 200)
  const members = await ctx.members()
  const hits = members.filter((member) => {
    if (member.id.toLowerCase() === query) {
      return true
    }
    const email = member.email.toLowerCase()
    if (email && email === query) {
      return true
    }
    const emailLocal = email.split('@')[0]
    return [member.name, member.displayName, member.realName, emailLocal].some(
      (value) => value && value.toLowerCase().includes(query)
    )
  })
  return {
    total: hits.length,
    users: hits.slice(0, limit).map((member) => ({
      id: member.id,
      name: member.name,
      display_name: member.displayName,
      real_name: member.realName,
      is_bot: member.isBot
    }))
  }
}

export async function slackCheckChannel(ctx: SlackContext, args: { channel: string }) {
  const target = await ctx.resolveChannel(args.channel)
  const res = await ctx.call('conversations.info', { channel: target.channel })
  const channel = res.channel ?? {}
  return {
    id: String(channel.id ?? target.channel),
    name: channel.name ? String(channel.name) : null,
    is_private: Boolean(channel.is_private ?? channel.is_group ?? false),
    is_im: Boolean(channel.is_im),
    is_archived: Boolean(channel.is_archived),
    is_member: Boolean(channel.is_member ?? channel.is_im ?? false)
  }
}

export async function slackReadChannel(
  ctx: SlackContext,
  args: { channel: string; limit?: number; before?: string; oldest?: string; latest?: string }
) {
  const target = await ctx.resolveChannel(args.channel)
  const limit = clampInt(args.limit, 20, 1, 100)
  const latest = args.before ?? args.latest
  const res = await ctx.call('conversations.history', {
    channel: target.channel,
    limit,
    ...(latest ? { latest: checkTs(latest, args.before ? 'before' : 'latest') } : {}),
    ...(args.oldest ? { oldest: checkTs(args.oldest, 'oldest') } : {}),
    inclusive: false
  })
  const raw = ((res.messages as SlackResult[] | undefined) ?? []).slice().reverse()
  const messages = []
  for (const message of raw) {
    messages.push(await viewMessage(ctx, message))
  }
  return {
    channel: target.channel,
    messages,
    next_before: res.has_more && messages.length > 0 ? messages[0]!.ts : null
  }
}

/** channel may be an id, #name or a Slack link; a link gives the thread when thread_ts is left out. */
export async function slackReadThread(ctx: SlackContext, args: { channel: string; thread_ts?: string; limit?: number }) {
  const target = await ctx.resolveChannel(args.channel)
  const threadTs = args.thread_ts?.trim() || target.threadTs || target.ts
  if (!threadTs) {
    throw new Error('Give thread_ts, or a Slack link to a message in the thread')
  }
  const limit = clampInt(args.limit, 50, 1, 200)
  const res = await ctx.call('conversations.replies', { channel: target.channel, ts: threadTs, limit })
  const messages = []
  for (const message of (res.messages as SlackResult[] | undefined) ?? []) {
    messages.push(await viewMessage(ctx, message))
  }
  return messages
}
