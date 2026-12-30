import { describe, expect, it } from 'vitest'
import { errorText } from '../src/mcp-errors.js'
import { parseSlackUrl } from '../src/slack-context.js'
import { SlackApiError, toSlackApiError } from '../src/slack-web.js'
import { slackCheckChannel, slackFindChannels, slackFindUser } from '../src/tools-read.js'
import { makeContext, platformError } from './fake-web.js'

const CHANNELS = {
  channels: [
    { id: 'C111', name: 'general', is_private: false, is_member: true, topic: { value: 'all' }, purpose: { value: 'p' } },
    { id: 'G222', name: 'Dev-Secret', is_private: true, is_member: true, topic: { value: '' }, purpose: { value: '' } },
    { id: 'C333', name: 'random', is_private: false, is_member: false, topic: { value: '' }, purpose: { value: '' } }
  ]
}
const MEMBERS = {
  members: [
    { id: 'U1', name: 'alice', profile: { display_name: 'Alice', real_name: 'Alice Example', email: 'alice@example.com' } },
    { id: 'U2', name: 'demo-bot', is_bot: true, profile: { display_name: '', real_name: 'Demo Bot' } },
    { id: 'U3', name: 'sam', profile: { display_name: 'Sam', real_name: 'Sam One', email: 'bob@example.com' } },
    { id: 'U4', name: 'sam2', profile: { display_name: 'Sam', real_name: 'Sam Two' } },
    { id: 'U5', name: 'gone', deleted: true, profile: {} }
  ]
}

describe('target resolver', () => {
  it('reads Slack links with and without a thread', () => {
    expect(parseSlackUrl('https://example.slack.com/archives/C111/p1700000000123456')).toEqual({
      channel: 'C111',
      ts: '1700000000.123456'
    })
    expect(
      parseSlackUrl('https://example.slack.com/archives/C111/p1700000001000200?thread_ts=1700000000.123456&cid=C111')
    ).toEqual({ channel: 'C111', ts: '1700000001.000200', threadTs: '1700000000.123456' })
    expect(parseSlackUrl('https://example.slack.com/archives/G222')).toEqual({ channel: 'G222' })
    expect(parseSlackUrl('https://evil.example.com/archives/C111/p1700000000123456')).toBeNull()
    expect(parseSlackUrl('https://example.slack.com.evil.io/archives/C111/p1700000000123456')).toBeNull()
    expect(parseSlackUrl('http://example.slack.com/archives/C111/p1700000000123456')).toBeNull()
  })

  it('resolves ids, #names, mentions and links to the same channel', async () => {
    const { ctx, call } = makeContext({ 'conversations.list': CHANNELS })
    expect((await ctx.resolveChannel('C111')).channel).toBe('C111')
    expect((await ctx.resolveChannel('#general')).channel).toBe('C111')
    expect((await ctx.resolveChannel('dev-secret')).channel).toBe('G222')
    expect((await ctx.resolveChannel('<#C333|random>')).channel).toBe('C333')
    expect(await ctx.resolveChannel('https://example.slack.com/archives/D999/p1700000000123456')).toEqual({
      channel: 'D999',
      ts: '1700000000.123456',
      dm: false
    })
    await expect(ctx.resolveChannel('#nope')).rejects.toThrow('No channel named #nope')
    await expect(ctx.resolveChannel('@alice')).rejects.toThrow('is a person')
    await expect(ctx.resolveChannel('https://example.com/x')).rejects.toThrow('Not a Slack message link')
    expect(call.calls.filter((c) => c.method === 'conversations.list')).toHaveLength(1)
    expect(call.calls[0]!.args).toMatchObject({ types: 'public_channel,private_channel', exclude_archived: true })
  })

  it('opens a DM for @name, U... and <@U..>, and refuses ambiguous names', async () => {
    const { ctx, call } = makeContext({
      'users.list': MEMBERS,
      'conversations.open': (args) => ({ channel: { id: `D-${args.users}` } })
    })
    expect(await ctx.resolveTarget('@alice')).toEqual({ channel: 'D-U1', dm: true })
    expect(await ctx.resolveTarget('@Alice Example')).toEqual({ channel: 'D-U1', dm: true })
    expect((await ctx.resolveTarget('U3')).channel).toBe('D-U3')
    expect((await ctx.resolveTarget('<@U3|sam>')).channel).toBe('D-U3')
    await expect(ctx.resolveTarget('@Sam')).rejects.toThrow('matches 2 people')
    await expect(ctx.resolveTarget('@nobody')).rejects.toThrow('No Slack user named')
    expect(call.calls.filter((c) => c.method === 'users.list')).toHaveLength(1)
  })
})

describe('lookup tools', () => {
  it('slack_find_channels filters by name (case-insensitive) and membership, and pages', async () => {
    let page = 0
    const { ctx } = makeContext({
      'conversations.list': () =>
        page++ === 0
          ? { channels: CHANNELS.channels.slice(0, 2), response_metadata: { next_cursor: 'next' } }
          : { channels: CHANNELS.channels.slice(2) }
    })
    const all = await slackFindChannels(ctx, {})
    expect(all.channels.map((c) => c.id)).toEqual(['C111', 'G222', 'C333'])
    expect((await slackFindChannels(ctx, { query: 'SECRET' })).channels).toEqual([
      { id: 'G222', name: 'Dev-Secret', is_private: true, is_member: true, topic: '', purpose: '' }
    ])
    expect((await slackFindChannels(ctx, { joined_only: true })).channels.map((c) => c.id)).toEqual(['C111', 'G222'])
    expect((await slackFindChannels(ctx, { limit: 1 })).channels).toHaveLength(1)
  })

  it('slack_find_user matches handle, names, email and id, skipping deleted users', async () => {
    const { ctx } = makeContext({ 'users.list': MEMBERS })
    expect((await slackFindUser(ctx, { query: '@ali' })).users).toEqual([
      { id: 'U1', name: 'alice', display_name: 'Alice', real_name: 'Alice Example', is_bot: false }
    ])
    expect((await slackFindUser(ctx, { query: 'bob' })).users.map((u) => u.id)).toEqual(['U3'])
    expect((await slackFindUser(ctx, { query: 'Alice@Example.com' })).users.map((u) => u.id)).toEqual(['U1'])
    expect((await slackFindUser(ctx, { query: 'u2' })).users[0]).toMatchObject({ id: 'U2', is_bot: true })
    expect((await slackFindUser(ctx, { query: 'gone' })).users).toEqual([])
    await expect(slackFindUser(ctx, { query: '  ' })).rejects.toThrow()
  })

  it('slack_check_channel reports membership and privacy for a link', async () => {
    const { ctx, call } = makeContext({
      'conversations.info': { channel: { id: 'G222', name: 'dev-secret', is_private: true, is_member: false } }
    })
    expect(await slackCheckChannel(ctx, { channel: 'https://example.slack.com/archives/G222/p1700000000123456' })).toEqual({
      id: 'G222',
      name: 'dev-secret',
      is_private: true,
      is_im: false,
      is_archived: false,
      is_member: false
    })
    expect(call.calls.at(-1)).toEqual({ method: 'conversations.info', args: { channel: 'G222' } })
  })
})

describe('Slack errors', () => {
  it('names the exact scope on missing_scope', async () => {
    const { ctx } = makeContext({ 'conversations.list': () => { throw platformError('missing_scope', { needed: 'groups:read' }) } })
    await expect(slackFindChannels(ctx, {})).rejects.toThrow('Add the Bot Token Scope "groups:read"')
    const fromTable = toSlackApiError('pins.add', platformError('missing_scope'))
    expect(fromTable.message).toContain('"pins:write"')
    expect(fromTable).toBeInstanceOf(SlackApiError)
    expect(fromTable.code).toBe('missing_scope')
  })

  it('never returns a token in tool errors', () => {
    const token = 'xoxb-FAKE-abcdefSECRET'
    const error = new Error(`request failed for ${token} and xoxp-FAKE-other`)
    const text = errorText(error, [token])
    expect(text).not.toContain('abcdefSECRET')
    expect(text).not.toContain('xoxp-FAKE')
    expect(toSlackApiError('auth.test', error).message).not.toContain('abcdefSECRET')
  })
})
