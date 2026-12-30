import { checkTs, type SlackContext } from './slack-context.js'
import { slackErrorCode, type SlackResult } from './slack-web.js'

const MAX_SCHEDULE_DAYS = 120

/** Unix seconds from a number, a digit string or an ISO date; must be in the future and within 120 days. */
export function parsePostAt(value: string | number, nowMs: number): number {
  let seconds: number
  if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(String(value).trim())) {
    seconds = Math.trunc(Number(value))
  } else {
    const ms = Date.parse(String(value))
    if (Number.isNaN(ms)) {
      throw new Error(`post_at must be Unix seconds or an ISO date such as 2030-01-15T09:00:00Z, got "${value}"`)
    }
    seconds = Math.trunc(ms / 1000)
  }
  const now = Math.trunc(nowMs / 1000)
  if (seconds <= now) {
    throw new Error('post_at is in the past; give a future time')
  }
  if (seconds > now + MAX_SCHEDULE_DAYS * 86_400) {
    throw new Error(`post_at is more than ${MAX_SCHEDULE_DAYS} days ahead; Slack refuses that`)
  }
  return seconds
}

export async function slackPost(
  ctx: SlackContext,
  args: { channel: string; text: string; thread_ts?: string; post_at?: string | number }
) {
  if (!args.text.trim()) {
    throw new Error('text is empty')
  }
  const target = await ctx.resolveTarget(args.channel)
  const threadTs = args.thread_ts?.trim() ? checkTs(args.thread_ts, 'thread_ts') : target.threadTs ?? target.ts
  const base = { channel: target.channel, text: args.text, ...(threadTs ? { thread_ts: threadTs } : {}) }
  if (args.post_at !== undefined && args.post_at !== '') {
    const postAt = parsePostAt(args.post_at, ctx.now())
    const res = await ctx.call('chat.scheduleMessage', { ...base, post_at: postAt })
    return {
      channel: String(res.channel ?? target.channel),
      scheduled_message_id: String(res.scheduled_message_id),
      post_at: postAt,
      post_at_iso: new Date(postAt * 1000).toISOString(),
      thread_ts: threadTs ?? null
    }
  }
  const res = await ctx.call('chat.postMessage', { ...base, unfurl_links: false })
  const channel = String(res.channel ?? target.channel)
  const ts = String(res.ts)
  return { channel, ts, thread_ts: threadTs ?? null, link: await ctx.permalink(channel, ts, threadTs) }
}

async function findMessage(ctx: SlackContext, channel: string, ts: string, threadTs?: string): Promise<SlackResult | null> {
  const window = { channel, oldest: ts, latest: ts, inclusive: true, limit: 1 }
  const history = await ctx.call('conversations.history', window)
  const top = ((history.messages as SlackResult[] | undefined) ?? []).find((m) => m.ts === ts)
  if (top) {
    return top
  }
  // replies always lists the thread parent first, so leave room for it
  const replies = await ctx.call('conversations.replies', { ...window, limit: 10, ts: threadTs ?? ts })
  return ((replies.messages as SlackResult[] | undefined) ?? []).find((m) => m.ts === ts) ?? null
}

/** Throws unless the message at channel/ts was posted by this bot. */
async function ownMessage(ctx: SlackContext, input: { channel: string; ts?: string; thread_ts?: string }) {
  const target = await ctx.resolveChannel(input.channel)
  const raw = input.ts?.trim() || target.ts
  if (!raw) {
    throw new Error('Give ts, or a Slack link to the message')
  }
  const ts = checkTs(raw, 'ts')
  const message = await findMessage(ctx, target.channel, ts, input.thread_ts?.trim() || target.threadTs)
  if (!message) {
    throw new Error(`No message ${ts} in ${target.channel} that the bot can read; pass thread_ts for a thread reply`)
  }
  const me = await ctx.identity()
  const mine = message.user === me.userId || (me.botId !== null && message.bot_id === me.botId)
  if (!mine) {
    throw new Error('That message was not posted by this bot; slack_edit and slack_delete only touch the bot\'s own messages')
  }
  return { channel: target.channel, ts }
}

export async function slackEdit(ctx: SlackContext, args: { channel: string; ts?: string; thread_ts?: string; text: string }) {
  if (!args.text.trim()) {
    throw new Error('text is empty; use slack_delete to remove a message')
  }
  const { channel, ts } = await ownMessage(ctx, args)
  await ctx.call('chat.update', { channel, ts, text: args.text })
  return { channel, ts, edited: true }
}

export async function slackDelete(ctx: SlackContext, args: { channel: string; ts?: string; thread_ts?: string }) {
  const { channel, ts } = await ownMessage(ctx, args)
  await ctx.call('chat.delete', { channel, ts })
  return { channel, ts, deleted: true }
}

export async function slackScheduledList(ctx: SlackContext, args: { channel?: string }) {
  const channel = args.channel ? (await ctx.resolveTarget(args.channel)).channel : undefined
  const res = await ctx.call('chat.scheduledMessages.list', { limit: 100, ...(channel ? { channel } : {}) })
  return ((res.scheduled_messages as SlackResult[] | undefined) ?? []).map((item) => ({
    id: String(item.id),
    channel_id: String(item.channel_id),
    post_at: Number(item.post_at),
    post_at_iso: new Date(Number(item.post_at) * 1000).toISOString(),
    text: String(item.text ?? '')
  }))
}

export async function slackScheduledCancel(ctx: SlackContext, args: { channel: string; scheduled_message_id: string }) {
  const target = await ctx.resolveTarget(args.channel)
  await ctx.call('chat.deleteScheduledMessage', { channel: target.channel, scheduled_message_id: args.scheduled_message_id })
  return { channel: target.channel, scheduled_message_id: args.scheduled_message_id, cancelled: true }
}

async function messageTarget(ctx: SlackContext, channel: string, timestamp: string | undefined) {
  const target = await ctx.resolveChannel(channel)
  const ts = timestamp?.trim() || target.ts
  if (!ts) {
    throw new Error('Give timestamp, or a Slack link to the message')
  }
  return { channel: target.channel, ts: checkTs(ts, 'timestamp') }
}

/** Calls Slack and turns the given "already in that state" error codes into success. */
async function idempotent(run: () => Promise<unknown>, okCodes: string[]): Promise<boolean> {
  try {
    await run()
    return false
  } catch (error) {
    if (okCodes.includes(slackErrorCode(error) ?? '')) {
      return true
    }
    throw error
  }
}

export function emojiName(emoji: string): string {
  const name = emoji.trim().replace(/^:+|:+$/g, '')
  if (!name || /\s/.test(name)) {
    throw new Error(`Not an emoji name: "${emoji}"`)
  }
  return name
}

export async function slackReact(
  ctx: SlackContext,
  args: { channel: string; timestamp?: string; emoji: string; remove?: boolean }
) {
  const { channel, ts } = await messageTarget(ctx, args.channel, args.timestamp)
  const name = emojiName(args.emoji)
  const call = { channel, timestamp: ts, name }
  const unchanged = args.remove
    ? await idempotent(() => ctx.call('reactions.remove', call), ['no_reaction'])
    : await idempotent(() => ctx.call('reactions.add', call), ['already_reacted'])
  return { ok: true as const, channel, timestamp: ts, emoji: name, removed: Boolean(args.remove), unchanged }
}

export async function slackPin(ctx: SlackContext, args: { channel: string; timestamp?: string; unpin?: boolean }) {
  const { channel, ts } = await messageTarget(ctx, args.channel, args.timestamp)
  const call = { channel, timestamp: ts }
  const unchanged = args.unpin
    ? await idempotent(() => ctx.call('pins.remove', call), ['no_pin'])
    : await idempotent(() => ctx.call('pins.add', call), ['already_pinned'])
  return { ok: true as const, channel, timestamp: ts, pinned: !args.unpin, unchanged }
}

const CANVAS_HINTS: Record<string, string> = {
  channel_canvas_already_exists: 'this channel already has a channel canvas; open it in Slack or create a standalone canvas without channel',
  free_teams_cannot_create_non_tabbed_canvases: 'free workspaces can only create channel canvases; pass channel',
  free_team_canvas_tab_already_exists: 'this channel already has a canvas tab and free workspaces allow only one',
  not_in_channel: 'invite the bot to the channel first (/invite @bot)'
}

export async function slackCreateCanvas(ctx: SlackContext, args: { title: string; markdown: string; channel?: string }) {
  if (!args.markdown.trim()) {
    throw new Error('markdown is empty')
  }
  const document_content = { type: 'markdown', markdown: args.markdown }
  try {
    if (args.channel) {
      const target = await ctx.resolveChannel(args.channel)
      const res = await ctx.call('conversations.canvases.create', {
        channel_id: target.channel,
        ...(args.title.trim() ? { title: args.title } : {}),
        document_content
      })
      return { canvas_id: String(res.canvas_id), channel: target.channel }
    }
    const res = await ctx.call('canvases.create', { title: args.title, document_content })
    return { canvas_id: String(res.canvas_id), channel: null }
  } catch (error) {
    const hint = CANVAS_HINTS[slackErrorCode(error) ?? '']
    if (hint && error instanceof Error) {
      throw new Error(`${error.message}: ${hint}`)
    }
    throw error
  }
}
