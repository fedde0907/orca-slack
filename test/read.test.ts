import { describe, expect, it } from 'vitest'
import { slackReadChannel, slackReadThread } from '../src/tools-read.js'
import { makeContext } from './fake-web.js'

const HISTORY = {
  has_more: true,
  messages: [
    {
      ts: '1700000300.000000',
      user: 'U1',
      text: 'newest',
      files: [{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 10 }],
      reactions: [{ name: 'eyes', count: 2 }]
    },
    { ts: '1700000200.000000', bot_id: 'B9', text: 'bot', thread_ts: '1700000200.000000', reply_count: 3 },
    { ts: '1700000100.000000', user: 'U1', text: 'oldest' }
  ]
}

describe('slack_read_channel', () => {
  it('returns oldest first with authors, files, reactions and the next before cursor', async () => {
    const { ctx, call } = makeContext({
      'conversations.history': HISTORY,
      'users.info': { user: { name: 'alice', profile: { display_name: 'Alice' } } },
      'bots.info': { bot: { name: 'deploy-bot' } }
    })
    const res = await slackReadChannel(ctx, { channel: 'C1', limit: 3, before: '1700000400.000000' })
    expect(call.calls.find((c) => c.method === 'conversations.history')!.args).toEqual({
      channel: 'C1',
      limit: 3,
      latest: '1700000400.000000',
      inclusive: false
    })
    expect(res.messages.map((m) => m.text)).toEqual(['oldest', 'bot', 'newest'])
    expect(res.messages[1]).toMatchObject({ author: 'deploy-bot', bot: true, reply_count: 3, thread_ts: '1700000200.000000' })
    expect(res.messages[2]).toMatchObject({
      author: 'Alice',
      files: ['a.png'],
      file_info: [{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 10 }],
      reactions: [{ name: 'eyes', count: 2 }]
    })
    expect(res.next_before).toBe('1700000100.000000')
    expect(call.calls.filter((c) => c.method === 'users.info')).toHaveLength(1)
  })

  it('clamps the limit to 100 and has no cursor at the end', async () => {
    const { ctx, call } = makeContext({ 'conversations.history': { has_more: false, messages: [] } })
    const res = await slackReadChannel(ctx, { channel: 'C1', limit: 500 })
    expect(call.calls.at(-1)!.args).toMatchObject({ limit: 100 })
    expect(res.next_before).toBeNull()
    await expect(slackReadChannel(ctx, { channel: 'C1', before: 'yesterday' })).rejects.toThrow('Slack ts')
  })
})

describe('slack_read_thread', () => {
  const REPLIES = {
    messages: [
      { ts: '1700000000.000100', user: 'U1', text: 'q', files: [{ id: 'F2', name: 'log.txt', mimetype: 'text/plain', size: 5 }] },
      { ts: '1700000001.000100', bot_id: 'B1', username: 'Orca', text: 'a' }
    ]
  }

  it('keeps the old channel + thread_ts call working', async () => {
    const { ctx, call } = makeContext({ 'conversations.replies': REPLIES, 'users.info': { user: { name: 'alice' } } })
    const res = await slackReadThread(ctx, { channel: 'C1', thread_ts: '1700000000.000100' })
    expect(call.calls.find((c) => c.method === 'conversations.replies')!.args).toEqual({
      channel: 'C1',
      ts: '1700000000.000100',
      limit: 50
    })
    expect(res.map((m) => [m.ts, m.user, m.bot, m.text, m.author])).toEqual([
      ['1700000000.000100', 'U1', false, 'q', 'alice'],
      ['1700000001.000100', null, true, 'a', 'Orca']
    ])
    expect(res[0]!.files).toEqual(['log.txt'])
    expect(res[0]!.file_info).toEqual([{ id: 'F2', name: 'log.txt', mimetype: 'text/plain', size: 5 }])
  })

  it('takes the thread from a link to a reply', async () => {
    const { ctx, call } = makeContext({ 'conversations.replies': REPLIES, 'users.info': {} })
    await slackReadThread(ctx, {
      channel: 'https://example.slack.com/archives/C7/p1700000001000100?thread_ts=1700000000.000100&cid=C7'
    })
    expect(call.calls.find((c) => c.method === 'conversations.replies')!.args).toMatchObject({ channel: 'C7', ts: '1700000000.000100' })
    await expect(slackReadThread(ctx, { channel: 'C7' })).rejects.toThrow('Give thread_ts')
  })
})
