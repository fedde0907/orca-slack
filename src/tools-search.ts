import type { SlackContext } from './slack-context.js'
import { mapLimit, paginate, slackErrorCode, type SlackResult } from './slack-web.js'

export const SEARCH_LIMITS = {
  maxDays: 90,
  maxChannels: 50,
  /** Messages read per channel (200 a page). */
  maxMessagesPerChannel: 1000,
  /** Threads opened when include_threads is on, across all channels. */
  maxThreads: 40,
  concurrency: 4
}

export type SearchArgs = {
  query: string
  channel?: string
  days?: number
  include_threads?: boolean
  limit?: number
}

export type SearchHit = {
  channel_id: string
  channel_name: string | null
  ts: string
  thread_ts: string | null
  author: string
  excerpt: string
  link: string | null
}

/** Lower-cased words; every one must appear in the message (AND). */
export function searchTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.trim())
    .filter(Boolean)
}

export function messageMatches(message: SlackResult, terms: string[]): boolean {
  const haystack = [
    message.text ?? '',
    ...((message.files as SlackResult[] | undefined) ?? []).map((file) => `${file.name ?? ''} ${file.title ?? ''}`),
    ...((message.attachments as SlackResult[] | undefined) ?? []).map((a) => `${a.title ?? ''} ${a.text ?? ''} ${a.fallback ?? ''}`)
  ]
    .join('\n')
    .toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

/** About 200 characters around the first term. */
export function excerpt(text: string, terms: string[], width = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= width) {
    return flat
  }
  const at = Math.max(0, flat.toLowerCase().indexOf(terms[0] ?? ''))
  const start = Math.max(0, Math.min(at - Math.floor(width / 3), flat.length - width))
  return `${start > 0 ? '…' : ''}${flat.slice(start, start + width)}${start + width < flat.length ? '…' : ''}`
}

async function searchWithUserToken(ctx: SlackContext, args: SearchArgs, terms: string[], days: number, limit: number) {
  const parts = [...terms]
  if (args.channel) {
    const target = await ctx.resolveChannel(args.channel)
    parts.push(`in:<#${target.channel}>`)
  }
  const after = new Date(ctx.now() - (days + 1) * 86_400_000).toISOString().slice(0, 10)
  parts.push(`after:${after}`)
  const res = await ctx.userCall!('search.messages', { query: parts.join(' '), count: limit, sort: 'timestamp', sort_dir: 'desc' })
  const matches = (res.messages?.matches as SlackResult[] | undefined) ?? []
  const hits: SearchHit[] = matches.map((match) => {
    const permalink = typeof match.permalink === 'string' ? match.permalink : null
    const threadTs = permalink ? new URL(permalink).searchParams.get('thread_ts') : null
    return {
      channel_id: String(match.channel?.id ?? ''),
      channel_name: match.channel?.name ? String(match.channel.name) : null,
      ts: String(match.ts),
      thread_ts: threadTs,
      author: String(match.username ?? match.user ?? 'unknown'),
      excerpt: excerpt(String(match.text ?? ''), terms),
      link: permalink
    }
  })
  const total = Number(res.messages?.total ?? hits.length)
  return { source: 'search.messages' as const, results: hits, total_matches: total, scanned: null, truncated: total > hits.length }
}

/** Keyword search with the bot token: scans recent history of the given channel or the channels the bot is in. */
export async function slackSearch(ctx: SlackContext, args: SearchArgs) {
  const terms = searchTerms(args.query)
  if (terms.length === 0) {
    throw new Error('Give at least one word to search for')
  }
  const days = Math.min(Math.max(Math.trunc(args.days ?? 14), 1), SEARCH_LIMITS.maxDays)
  const limit = Math.min(Math.max(Math.trunc(args.limit ?? 20), 1), 100)

  let fallbackReason: string | null = null
  if (ctx.userCall) {
    try {
      return await searchWithUserToken(ctx, args, terms, days, limit)
    } catch (error) {
      const why = error instanceof Error ? error.message : String(slackErrorCode(error) ?? 'error')
      fallbackReason = `SLACK_USER_TOKEN search failed (${why}); scanned with the bot token instead`
    }
  }

  let channels: { id: string; name: string | null }[]
  let channelsCapped = false
  if (args.channel) {
    const target = await ctx.resolveChannel(args.channel)
    channels = [{ id: target.channel, name: await ctx.channelName(target.channel) }]
  } else {
    const joined = await paginate(
      ctx.call,
      'users.conversations',
      { types: 'public_channel,private_channel', exclude_archived: true, limit: 200 },
      'channels'
    )
    channelsCapped = joined.length > SEARCH_LIMITS.maxChannels
    channels = joined.slice(0, SEARCH_LIMITS.maxChannels).map((c: SlackResult) => ({ id: String(c.id), name: c.name ? String(c.name) : null }))
  }

  const oldest = ((ctx.now() - days * 86_400_000) / 1000).toFixed(6)
  const found: { channel: { id: string; name: string | null }; message: SlackResult }[] = []
  const threadCandidates: { channel: { id: string; name: string | null }; ts: string }[] = []
  const failed: { channel_id: string; error: string }[] = []
  let scannedMessages = 0
  let messagesCapped = false

  // once one channel stops the search, the other workers make no more Slack calls
  let stopped = false
  await mapLimit(channels, SEARCH_LIMITS.concurrency, async (channel) => {
    let cursor: string | undefined
    let read = 0
    try {
      while (!stopped && read < SEARCH_LIMITS.maxMessagesPerChannel) {
        const res = await ctx.call('conversations.history', {
          channel: channel.id,
          oldest,
          limit: Math.min(200, SEARCH_LIMITS.maxMessagesPerChannel - read),
          ...(cursor ? { cursor } : {})
        })
        const messages = (res.messages as SlackResult[] | undefined) ?? []
        read += messages.length
        for (const message of messages) {
          if (messageMatches(message, terms)) {
            found.push({ channel, message })
          }
          if (args.include_threads && Number(message.reply_count ?? 0) > 0 && Number(message.latest_reply ?? message.ts) >= Number(oldest)) {
            threadCandidates.push({ channel, ts: String(message.ts) })
          }
        }
        cursor = res.response_metadata?.next_cursor || undefined
        if (!cursor || !res.has_more) {
          break
        }
        if (read >= SEARCH_LIMITS.maxMessagesPerChannel) {
          messagesCapped = true
        }
      }
    } catch (error) {
      if (args.channel || slackErrorCode(error) === 'missing_scope' || slackErrorCode(error) === 'ratelimited') {
        stopped = true
        throw error
      }
      failed.push({ channel_id: channel.id, error: slackErrorCode(error) ?? 'error' })
    }
    scannedMessages += read
  })

  threadCandidates.sort((a, b) => Number(b.ts) - Number(a.ts))
  const threads = threadCandidates.slice(0, SEARCH_LIMITS.maxThreads)
  const threadsCapped = threadCandidates.length > threads.length
  await mapLimit(threads, SEARCH_LIMITS.concurrency, async ({ channel, ts }) => {
    try {
      const res = await ctx.call('conversations.replies', { channel: channel.id, ts, oldest, limit: 200 })
      for (const reply of (res.messages as SlackResult[] | undefined) ?? []) {
        if (reply.ts !== ts && messageMatches(reply, terms)) {
          found.push({ channel, message: reply })
        }
      }
    } catch (error) {
      failed.push({ channel_id: channel.id, error: slackErrorCode(error) ?? 'error' })
    }
  })

  found.sort((a, b) => Number(b.message.ts) - Number(a.message.ts))
  const results: SearchHit[] = []
  for (const { channel, message } of found.slice(0, limit)) {
    const ts = String(message.ts)
    const threadTs = message.thread_ts ? String(message.thread_ts) : null
    results.push({
      channel_id: channel.id,
      channel_name: channel.name,
      ts,
      thread_ts: threadTs,
      author: await ctx.authorOf(message),
      excerpt: excerpt(String(message.text ?? ''), terms),
      link: await ctx.permalink(channel.id, ts, threadTs ?? undefined)
    })
  }
  return {
    source: 'bot_scan' as const,
    results,
    total_matches: found.length,
    scanned: { channels: channels.length, messages: scannedMessages, threads: threads.length, days },
    truncated: found.length > limit || channelsCapped || messagesCapped || threadsCapped,
    ...(failed.length ? { failed_channels: failed } : {}),
    ...(fallbackReason ? { note: fallbackReason } : {})
  }
}
