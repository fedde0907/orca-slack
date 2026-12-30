import { describe, expect, it } from 'vitest'
import { SEARCH_LIMITS, slackSearch } from '../src/tools-search.js'
import { fakeCall, makeContext, platformError, rateLimitError } from './fake-web.js'

const NOW = 1_765_000_000_000
const recent = (offsetSeconds: number) => `${NOW / 1000 - offsetSeconds}.000100`

const JOINED = {
  channels: [
    { id: 'C1', name: 'dev' },
    { id: 'C2', name: 'ops' }
  ]
}

function history(byChannel: Record<string, object[]>) {
  return (args: Record<string, unknown>) => ({ messages: byChannel[String(args.channel)] ?? [], has_more: false })
}

describe('slack_search (bot token scan)', () => {
  it('needs every word, ignores case, and returns links, authors and channel names', async () => {
    const { ctx, call } = makeContext(
      {
        'users.conversations': JOINED,
        'conversations.history': history({
          C1: [
            { ts: recent(60), user: 'U1', text: 'Deploy FAILED on staging' },
            { ts: recent(120), user: 'U1', text: 'deploy went fine' }
          ],
          C2: [{ ts: recent(30), user: 'U2', text: 'staging deploy failed again', thread_ts: recent(500) }]
        }),
        'users.info': (args) => ({ user: { name: String(args.user).toLowerCase() } })
      },
      { now: NOW }
    )
    const res = await slackSearch(ctx, { query: 'deploy  Failed' })
    expect(res.source).toBe('bot_scan')
    expect(res.results).toEqual([
      {
        channel_id: 'C2',
        channel_name: 'ops',
        ts: recent(30),
        thread_ts: recent(500),
        author: 'u2',
        excerpt: 'staging deploy failed again',
        link: `https://example.slack.com/archives/C2/p${recent(30).replace('.', '')}?thread_ts=${recent(500)}&cid=C2`
      },
      expect.objectContaining({ channel_id: 'C1', ts: recent(60), author: 'u1', link: `https://example.slack.com/archives/C1/p${recent(60).replace('.', '')}` })
    ])
    const scan = call.calls.find((c) => c.method === 'conversations.history')!
    expect(scan.args.oldest).toBe(((NOW - 14 * 86_400_000) / 1000).toFixed(6))
    expect(call.calls.find((c) => c.method === 'users.conversations')!.args).toMatchObject({
      types: 'public_channel,private_channel'
    })
  })

  it('scans only the given channel and honours days', async () => {
    const { ctx, call } = makeContext(
      {
        'conversations.list': { channels: [{ id: 'C2', name: 'ops' }] },
        'conversations.history': history({ C2: [{ ts: recent(10), user: 'U2', text: 'hello world' }] }),
        'users.info': {}
      },
      { now: NOW }
    )
    const res = await slackSearch(ctx, { query: 'world', channel: '#ops', days: 3 })
    expect(res.results.map((r) => r.channel_name)).toEqual(['ops'])
    expect(call.calls.some((c) => c.method === 'users.conversations')).toBe(false)
    expect(call.calls.find((c) => c.method === 'conversations.history')!.args).toMatchObject({
      channel: 'C2',
      oldest: ((NOW - 3 * 86_400_000) / 1000).toFixed(6)
    })
  })

  it('caps channels and messages per channel and marks the result truncated', async () => {
    const many = { channels: Array.from({ length: SEARCH_LIMITS.maxChannels + 5 }, (_, i) => ({ id: `C${i}`, name: `c${i}` })) }
    let inFlight = 0
    let peak = 0
    const { ctx, call } = makeContext(
      {
        'users.conversations': many,
        'conversations.history': async (args) => {
          inFlight++
          peak = Math.max(peak, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 1))
          inFlight--
          return {
            messages: Array.from({ length: Number(args.limit) }, (_, i) => ({ ts: recent(i + 1), text: 'nothing' })),
            has_more: true,
            response_metadata: { next_cursor: 'more' }
          }
        }
      },
      { now: NOW }
    )
    const res = await slackSearch(ctx, { query: 'needle' })
    const reads = call.calls.filter((c) => c.method === 'conversations.history')
    expect(new Set(reads.map((c) => c.args.channel)).size).toBe(SEARCH_LIMITS.maxChannels)
    expect(reads.length).toBe(SEARCH_LIMITS.maxChannels * (SEARCH_LIMITS.maxMessagesPerChannel / 200))
    expect(res.scanned!.messages).toBe(SEARCH_LIMITS.maxChannels * SEARCH_LIMITS.maxMessagesPerChannel)
    expect(res.truncated).toBe(true)
    expect(peak).toBeLessThanOrEqual(SEARCH_LIMITS.concurrency)
  })

  it('waits out a 429 and retries, and fails clearly when it persists', async () => {
    let attempts = 0
    const { ctx } = makeContext(
      {
        'users.conversations': { channels: [{ id: 'C1', name: 'dev' }] },
        'conversations.history': () => {
          if (attempts++ === 0) {
            throw rateLimitError(2)
          }
          return { messages: [{ ts: recent(5), user: 'U1', text: 'needle' }] }
        },
        'users.info': {}
      },
      { now: NOW }
    )
    expect((await slackSearch(ctx, { query: 'needle' })).results).toHaveLength(1)
    expect(attempts).toBe(2)

    const { ctx: stuck } = makeContext(
      {
        'users.conversations': { channels: [{ id: 'C1', name: 'dev' }] },
        'conversations.history': () => {
          throw rateLimitError(1)
        }
      },
      { now: NOW }
    )
    await expect(slackSearch(stuck, { query: 'needle' })).rejects.toThrow('rate-limited conversations.history')
  })

  it('reports the missing scope instead of an empty result', async () => {
    const { ctx } = makeContext({
      'users.conversations': { channels: [{ id: 'G1', name: 'secret' }] },
      'conversations.history': () => {
        throw platformError('missing_scope', { needed: 'groups:history' })
      }
    })
    await expect(slackSearch(ctx, { query: 'x' })).rejects.toThrow('Add the Bot Token Scope "groups:history"')
  })

  it('skips a channel it cannot read and says so', async () => {
    const { ctx } = makeContext(
      {
        'users.conversations': JOINED,
        'conversations.history': (args) => {
          if (args.channel === 'C1') {
            throw platformError('not_in_channel')
          }
          return { messages: [{ ts: recent(5), user: 'U1', text: 'needle' }] }
        },
        'users.info': {}
      },
      { now: NOW }
    )
    const res = await slackSearch(ctx, { query: 'needle' })
    expect(res.results).toHaveLength(1)
    expect(res).toMatchObject({ failed_channels: [{ channel_id: 'C1', error: 'not_in_channel' }] })
  })

  it('searches recently active thread replies only with include_threads', async () => {
    const handlers = {
      'users.conversations': { channels: [{ id: 'C1', name: 'dev' }] },
      'conversations.history': { messages: [{ ts: recent(900), user: 'U1', text: 'parent', reply_count: 2, latest_reply: recent(10) }] },
      'conversations.replies': {
        messages: [
          { ts: recent(900), user: 'U1', text: 'parent' },
          { ts: recent(10), user: 'U2', text: 'the needle is here', thread_ts: recent(900) }
        ]
      },
      'users.info': {}
    }
    const without = makeContext(handlers, { now: NOW })
    expect((await slackSearch(without.ctx, { query: 'needle' })).results).toEqual([])
    expect(without.call.calls.some((c) => c.method === 'conversations.replies')).toBe(false)

    const withThreads = makeContext(handlers, { now: NOW })
    const res = await slackSearch(withThreads.ctx, { query: 'needle', include_threads: true })
    expect(res.results).toMatchObject([{ ts: recent(10), thread_ts: recent(900) }])
    expect(res.scanned!.threads).toBe(1)
  })

  it('refuses an empty query', async () => {
    const { ctx } = makeContext({})
    await expect(slackSearch(ctx, { query: '   ' })).rejects.toThrow('at least one word')
  })
})

describe('slack_search with SLACK_USER_TOKEN', () => {
  it('uses search.messages with AND words, channel and date', async () => {
    const user = fakeCall({
      'search.messages': {
        messages: {
          total: 1,
          matches: [
            {
              channel: { id: 'C1', name: 'dev' },
              ts: '1764999000.000100',
              username: 'alice',
              text: 'deploy failed',
              permalink: 'https://example.slack.com/archives/C1/p1764999000000100?thread_ts=1764998000.000100'
            }
          ]
        }
      }
    })
    const { ctx, call } = makeContext({ 'conversations.list': { channels: [{ id: 'C1', name: 'dev' }] } }, { userCall: user, now: NOW })
    const res = await slackSearch(ctx, { query: 'Deploy failed', channel: '#dev', days: 7 })
    expect(res.source).toBe('search.messages')
    expect(user.calls[0]!.args.query).toBe('deploy failed in:<#C1> after:2025-11-28')
    expect(res.results[0]).toMatchObject({ channel_id: 'C1', thread_ts: '1764998000.000100', author: 'alice' })
    expect(call.calls.some((c) => c.method === 'conversations.history')).toBe(false)
  })

  it('falls back to the bot scan when search.messages is refused', async () => {
    const user = fakeCall({
      'search.messages': () => {
        throw platformError('not_allowed_token_type')
      }
    })
    const { ctx } = makeContext(
      {
        'users.conversations': { channels: [{ id: 'C1', name: 'dev' }] },
        'conversations.history': { messages: [{ ts: recent(5), user: 'U1', text: 'needle' }] },
        'users.info': {}
      },
      { userCall: user, now: NOW }
    )
    const res = await slackSearch(ctx, { query: 'needle' })
    expect(res.source).toBe('bot_scan')
    expect(res.results).toHaveLength(1)
    expect(res).toMatchObject({ note: expect.stringContaining('not_allowed_token_type') })
  })
})
