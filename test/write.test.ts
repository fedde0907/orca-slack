import { describe, expect, it } from 'vitest'
import {
  parsePostAt,
  slackCreateCanvas,
  slackDelete,
  slackEdit,
  slackPin,
  slackPost,
  slackReact,
  slackScheduledCancel,
  slackScheduledList
} from '../src/tools-write.js'
import { makeContext, platformError } from './fake-web.js'

const NOW = 1_765_000_000_000
const posted = (args: Record<string, unknown>) => ({ channel: args.channel, ts: '1765000001.000100' })

describe('slack_post', () => {
  it('posts to an id, a #name and a person (DM), and replies in the thread of a link', async () => {
    const { ctx, call } = makeContext({
      'chat.postMessage': posted,
      'conversations.list': { channels: [{ id: 'C2', name: 'ops' }] },
      'users.list': { members: [{ id: 'U1', name: 'alice', profile: {} }] },
      'conversations.open': { channel: { id: 'D1' } }
    })
    expect(await slackPost(ctx, { channel: 'C1', text: 'hi' })).toEqual({
      channel: 'C1',
      ts: '1765000001.000100',
      thread_ts: null,
      link: 'https://example.slack.com/archives/C1/p1765000001000100'
    })
    expect((await slackPost(ctx, { channel: '#ops', text: 'hi', thread_ts: '1765000000.000001' })).thread_ts).toBe(
      '1765000000.000001'
    )
    expect((await slackPost(ctx, { channel: '@alice', text: 'psst' })).channel).toBe('D1')
    expect(call.calls.find((c) => c.method === 'conversations.open')!.args).toEqual({ users: 'U1' })
    await slackPost(ctx, { channel: 'https://example.slack.com/archives/C9/p1765000000000200', text: 'in thread' })
    expect(call.calls.filter((c) => c.method === 'chat.postMessage').at(-1)!.args).toEqual({
      channel: 'C9',
      text: 'in thread',
      thread_ts: '1765000000.000200',
      unfurl_links: false
    })
    await expect(slackPost(ctx, { channel: 'C1', text: '  ' })).rejects.toThrow('empty')
  })

  it('schedules with post_at (Unix seconds or ISO) instead of posting', async () => {
    const { ctx, call } = makeContext(
      { 'chat.scheduleMessage': (args) => ({ channel: args.channel, scheduled_message_id: 'Q1', post_at: args.post_at }) },
      { now: NOW }
    )
    const res = await slackPost(ctx, { channel: 'C1', text: 'later', post_at: '2025-12-07T00:00:00Z' })
    expect(res).toEqual({
      channel: 'C1',
      scheduled_message_id: 'Q1',
      post_at: 1765065600,
      post_at_iso: '2025-12-07T00:00:00.000Z',
      thread_ts: null
    })
    expect(call.calls.at(-1)).toEqual({ method: 'chat.scheduleMessage', args: { channel: 'C1', text: 'later', post_at: 1765065600 } })
    expect(call.calls.some((c) => c.method === 'chat.postMessage')).toBe(false)
    expect(parsePostAt(1765003600, NOW)).toBe(1765003600)
    expect(parsePostAt('1765003600', NOW)).toBe(1765003600)
    expect(() => parsePostAt(1764000000, NOW)).toThrow('past')
    expect(() => parsePostAt(NOW / 1000 + 121 * 86_400, NOW)).toThrow('120 days')
    expect(() => parsePostAt('next tuesday', NOW)).toThrow('ISO')
  })
})

describe('slack_edit and slack_delete', () => {
  const own = { ts: '1765000000.000100', user: 'UBOT', bot_id: 'BBOT', text: 'mine' }
  const other = { ts: '1765000000.000200', user: 'U1', text: 'theirs' }
  const reply = { ts: '1765000000.000300', bot_id: 'BBOT', text: 'my reply', thread_ts: '1765000000.000100' }
  const handlers = {
    'conversations.history': (args: Record<string, unknown>) => ({
      messages: [own, other].filter((m) => m.ts === args.latest)
    }),
    // like Slack: the thread parent always comes first, whatever oldest/latest say
    'conversations.replies': (args: Record<string, unknown>) => ({
      messages: [own, ...[reply].filter((m) => m.ts === args.oldest)].slice(0, Number(args.limit ?? 1000))
    }),
    'chat.update': { ok: true },
    'chat.delete': { ok: true }
  }

  it('edits and deletes the bot\'s own messages, including a thread reply from a link', async () => {
    const { ctx, call } = makeContext(handlers)
    expect(await slackEdit(ctx, { channel: 'C1', ts: own.ts, text: 'fixed' })).toEqual({ channel: 'C1', ts: own.ts, edited: true })
    expect(call.calls.find((c) => c.method === 'chat.update')!.args).toEqual({ channel: 'C1', ts: own.ts, text: 'fixed' })
    const link = `https://example.slack.com/archives/C1/p${reply.ts.replace('.', '')}?thread_ts=${reply.thread_ts}&cid=C1`
    expect(await slackDelete(ctx, { channel: link })).toEqual({ channel: 'C1', ts: reply.ts, deleted: true })
    expect(call.calls.find((c) => c.method === 'conversations.replies')!.args).toMatchObject({ ts: reply.thread_ts })
  })

  it('refuses other people\'s and unknown messages without calling chat.update/delete', async () => {
    const { ctx, call } = makeContext(handlers)
    await expect(slackEdit(ctx, { channel: 'C1', ts: other.ts, text: 'x' })).rejects.toThrow('not posted by this bot')
    await expect(slackDelete(ctx, { channel: 'C1', ts: other.ts })).rejects.toThrow('not posted by this bot')
    await expect(slackDelete(ctx, { channel: 'C1', ts: '1765000009.000000' })).rejects.toThrow('No message')
    await expect(slackDelete(ctx, { channel: 'C1' })).rejects.toThrow('Give ts')
    expect(call.calls.some((c) => c.method === 'chat.update' || c.method === 'chat.delete')).toBe(false)
  })
})

describe('scheduled messages', () => {
  it('lists and cancels', async () => {
    const { ctx, call } = makeContext({
      'chat.scheduledMessages.list': { scheduled_messages: [{ id: 'Q1', channel_id: 'C1', post_at: 1765065600, text: 'later' }] },
      'chat.deleteScheduledMessage': { ok: true }
    })
    expect(await slackScheduledList(ctx, { channel: 'C1' })).toEqual([
      { id: 'Q1', channel_id: 'C1', post_at: 1765065600, post_at_iso: '2025-12-07T00:00:00.000Z', text: 'later' }
    ])
    expect(call.calls.at(-1)!.args).toEqual({ limit: 100, channel: 'C1' })
    expect(await slackScheduledCancel(ctx, { channel: 'C1', scheduled_message_id: 'Q1' })).toMatchObject({ cancelled: true })
    expect(call.calls.at(-1)).toEqual({ method: 'chat.deleteScheduledMessage', args: { channel: 'C1', scheduled_message_id: 'Q1' } })
  })
})

describe('slack_react', () => {
  it('adds and removes, trims colons, and treats already_reacted / no_reaction as success', async () => {
    const { ctx, call } = makeContext({
      'reactions.add': () => {
        throw platformError('already_reacted')
      },
      'reactions.remove': () => {
        throw platformError('no_reaction')
      }
    })
    expect(await slackReact(ctx, { channel: 'C1', timestamp: '1.2', emoji: ':eyes:' })).toEqual({
      ok: true,
      channel: 'C1',
      timestamp: '1.2',
      emoji: 'eyes',
      removed: false,
      unchanged: true
    })
    expect(call.calls.at(-1)).toEqual({ method: 'reactions.add', args: { channel: 'C1', timestamp: '1.2', name: 'eyes' } })
    expect(await slackReact(ctx, { channel: 'C1', timestamp: '1.2', emoji: 'eyes', remove: true })).toMatchObject({
      removed: true,
      unchanged: true
    })
    expect(call.calls.at(-1)!.method).toBe('reactions.remove')
  })

  it('takes the message from a link and still fails on real errors', async () => {
    const { ctx, call } = makeContext({
      'reactions.add': { ok: true },
      'reactions.remove': () => {
        throw platformError('missing_scope', { needed: 'reactions:write' })
      }
    })
    const res = await slackReact(ctx, { channel: 'https://example.slack.com/archives/C3/p1765000000000100', emoji: 'white_check_mark' })
    expect(res.unchanged).toBe(false)
    expect(call.calls.at(-1)!.args).toEqual({ channel: 'C3', timestamp: '1765000000.000100', name: 'white_check_mark' })
    await expect(slackReact(ctx, { channel: 'C3', timestamp: '1.2', emoji: 'x', remove: true })).rejects.toThrow('"reactions:write"')
    await expect(slackReact(ctx, { channel: 'C3', emoji: 'x' })).rejects.toThrow('Give timestamp')
  })
})

describe('slack_pin', () => {
  it('pins and unpins, treating already_pinned / no_pin as success', async () => {
    let pinned = false
    const { ctx, call } = makeContext({
      'pins.add': () => {
        if (pinned) {
          throw platformError('already_pinned')
        }
        pinned = true
        return { ok: true }
      },
      'pins.remove': () => {
        if (!pinned) {
          throw platformError('no_pin')
        }
        pinned = false
        return { ok: true }
      }
    })
    expect(await slackPin(ctx, { channel: 'C1', timestamp: '1.2' })).toMatchObject({ pinned: true, unchanged: false })
    expect(await slackPin(ctx, { channel: 'C1', timestamp: '1.2' })).toMatchObject({ pinned: true, unchanged: true })
    expect(await slackPin(ctx, { channel: 'C1', timestamp: '1.2', unpin: true })).toMatchObject({ pinned: false, unchanged: false })
    expect(await slackPin(ctx, { channel: 'C1', timestamp: '1.2', unpin: true })).toMatchObject({ pinned: false, unchanged: true })
    expect(call.calls.filter((c) => c.method.startsWith('pins.')).map((c) => c.args)).toEqual(
      Array(4).fill({ channel: 'C1', timestamp: '1.2' })
    )
  })
})

describe('slack_create_canvas', () => {
  it('creates a channel canvas or a standalone canvas from markdown', async () => {
    const { ctx, call } = makeContext({
      'conversations.canvases.create': { canvas_id: 'F1' },
      'canvases.create': { canvas_id: 'F2' }
    })
    expect(await slackCreateCanvas(ctx, { title: 'Notes', markdown: '# Hi', channel: 'C1' })).toEqual({ canvas_id: 'F1', channel: 'C1' })
    expect(call.calls.at(-1)!.args).toEqual({
      channel_id: 'C1',
      title: 'Notes',
      document_content: { type: 'markdown', markdown: '# Hi' }
    })
    expect(await slackCreateCanvas(ctx, { title: 'Solo', markdown: 'x' })).toEqual({ canvas_id: 'F2', channel: null })
    expect(call.calls.at(-1)).toEqual({
      method: 'canvases.create',
      args: { title: 'Solo', document_content: { type: 'markdown', markdown: 'x' } }
    })
  })

  it('explains missing_scope and an existing channel canvas', async () => {
    const { ctx } = makeContext({
      'conversations.canvases.create': () => {
        throw platformError('channel_canvas_already_exists')
      },
      'canvases.create': () => {
        throw platformError('missing_scope')
      }
    })
    await expect(slackCreateCanvas(ctx, { title: 't', markdown: 'x', channel: 'C1' })).rejects.toThrow('already has a channel canvas')
    await expect(slackCreateCanvas(ctx, { title: 't', markdown: 'x' })).rejects.toThrow('Add the Bot Token Scope "canvases:write"')
  })
})
