import { describe, expect, it } from 'vitest'
import { combinedWhitelist, isAllowedSender, type SelfIdentity, type Whitelist } from '../src/allow.js'
import {
  loadOrcaFrom,
  loadWhitelist,
  parseAllowedUserIds,
  parseDashboardPort,
  whitelistProblem
} from '../src/config.js'
import { handleSlackEvent, routeEvent, type HandlerDeps } from '../src/handler.js'
import { EventLog } from '../src/events.js'
import { ThinkingTimeouts } from '../src/status.js'
import { fakeSlack } from './fakes.js'
import { Store } from '../src/store.js'

const allowed: Whitelist = {
  userIds: parseAllowedUserIds(' U1, U2\nU3 UREVIEWBOT'),
  botIds: parseAllowedUserIds('BBUILD'),
  appIds: parseAllowedUserIds('AAPP')
}
const self: SelfIdentity = { userId: 'UBOT', botId: 'BSELF', appId: 'ASELF' }

describe('whitelist', () => {
  it('parses ids separated by commas or whitespace', () => {
    expect([...allowed.userIds]).toEqual(['U1', 'U2', 'U3', 'UREVIEWBOT'])
    expect(parseAllowedUserIds('').size).toBe(0)
  })

  it('refuses to start only when nobody could ever be let in', () => {
    const empty = loadWhitelist({})
    expect(whitelistProblem(empty, 0, 0)).toContain('all empty')
    expect(whitelistProblem(empty, 0, 43180)).toBeNull()
    expect(whitelistProblem(empty, 1, 0)).toBeNull()
    expect(whitelistProblem(loadWhitelist({ ALLOWED_SLACK_BOT_IDS: 'B1' }), 0, 0)).toBeNull()
  })

  it('reads DASHBOARD_PORT, 43180 by default and 0 for off', () => {
    expect(parseDashboardPort(undefined)).toBe(43180)
    expect(parseDashboardPort('0')).toBe(0)
    expect(parseDashboardPort(' 5000 ')).toBe(5000)
    expect(() => parseDashboardPort('70000')).toThrow('DASHBOARD_PORT')
    expect(() => parseDashboardPort('abc')).toThrow('DASHBOARD_PORT')
  })

  it('lets listed humans through, never edits or unknown users', () => {
    expect(isAllowedSender({ user: 'U1' }, allowed, self)).toBe(true)
    expect(isAllowedSender({ user: 'U1', subtype: 'file_share' }, allowed, self)).toBe(true)
    expect(isAllowedSender({ user: 'U9' }, allowed, self)).toBe(false)
    expect(isAllowedSender({ user: 'U1', subtype: 'message_changed' }, allowed, self)).toBe(false)
    expect(isAllowedSender({}, allowed, self)).toBe(false)
  })

  it('lets a bot through by its bot user id, bot id or app id', () => {
    // A bot's mention or thread reply: user is the bot user, bot_id and app_id come with it.
    expect(isAllowedSender({ user: 'UREVIEWBOT', bot_id: 'BX', app_id: 'AX' }, allowed, self)).toBe(true)
    expect(isAllowedSender({ bot_id: 'BBUILD', subtype: 'bot_message' }, allowed, self)).toBe(true)
    expect(isAllowedSender({ bot_id: 'BX', app_id: 'AAPP', subtype: 'bot_message' }, allowed, self)).toBe(true)
    expect(isAllowedSender({ user: 'U9', bot_id: 'BX', app_id: 'AX' }, allowed, self)).toBe(false)
    expect(isAllowedSender({ bot_id: 'BX', subtype: 'bot_message' }, allowed, self)).toBe(false)
  })

  it('always drops the bot itself, even when every list names it', () => {
    const everything: Whitelist = {
      userIds: new Set(['UBOT', 'U1']),
      botIds: new Set(['BSELF']),
      appIds: new Set(['ASELF'])
    }
    expect(isAllowedSender({ user: 'UBOT' }, everything, self)).toBe(false)
    expect(isAllowedSender({ user: 'UBOT', bot_id: 'BSELF' }, everything, self)).toBe(false)
    expect(isAllowedSender({ bot_id: 'BSELF', subtype: 'bot_message' }, everything, self)).toBe(false)
    expect(isAllowedSender({ app_id: 'ASELF', subtype: 'bot_message' }, everything, self)).toBe(false)
    // A whitelisted human's message that somehow carries the bot's bot_id is still the bot's own post.
    expect(isAllowedSender({ user: 'U1', bot_id: 'BSELF' }, everything, self)).toBe(false)
  })

  it('sends as a fixed plain name unless ORCA_FROM names another', () => {
    expect(loadOrcaFrom({})).toBe('orca-slack')
    expect(loadOrcaFrom({ ORCA_FROM: 'term_abc' })).toBe('term_abc')
    expect(() => loadOrcaFrom({ ORCA_FROM: 'orca_session_id:abc' })).toThrow('ORCA_FROM')
    expect(() => loadOrcaFrom({ ORCA_FROM: 'peer:x' })).toThrow('ORCA_FROM')
    expect(() => loadOrcaFrom({ ORCA_FROM: 'orca-bg-wake' })).toThrow('ORCA_FROM')
  })
})

describe('routeEvent', () => {
  const store = new Store(':memory:')
  const deps = { store, allowed, self }
  const base = { channel: 'C1', channel_type: 'channel', user: 'U1', ts: '2.0' }

  it('follows only threads the bot joined, and leaves mentions to app_mention', () => {
    const reply = { ...base, thread_ts: '1.0', text: 'more' }
    expect(routeEvent(deps, reply, 'message')).toBeNull()
    store.join('C1', '1.0', 'chat-a')
    expect(routeEvent(deps, reply, 'message')).toEqual({ threadTs: '1.0', rejoin: false, gated: true })
    expect(routeEvent(deps, { ...reply, text: '<@UBOT> hi' }, 'message')).toBeNull()
    expect(routeEvent(deps, { ...base, text: 'top level' }, 'message')).toBeNull()
  })

  it('takes a whitelisted bot in a joined thread but never its own reply there', () => {
    store.join('C1', '3.0', 'chat-c')
    const botReply = { channel: 'C1', channel_type: 'channel', ts: '3.5', thread_ts: '3.0' }
    expect(
      routeEvent(deps, { ...botReply, subtype: 'bot_message', bot_id: 'BBUILD', text: 'done' }, 'message')
    ).toEqual({ threadTs: '3.0', rejoin: false, gated: true })
    expect(
      routeEvent(deps, { ...botReply, user: 'UBOT', bot_id: 'BSELF', text: 'my answer' }, 'message')
    ).toBeNull()
  })

  it('ignores a left thread until an @mention rejoins it', () => {
    store.join('C1', '5.0', 'chat-b')
    store.leave('C1', '5.0')
    const reply = { ...base, thread_ts: '5.0', text: 'still there?' }
    expect(routeEvent(deps, reply, 'message')).toBeNull()
    expect(routeEvent(deps, { ...reply, text: '<@UBOT> back' }, 'app_mention')).toEqual({
      threadTs: '5.0',
      rejoin: true,
      gated: false
    })
  })

  it('takes every DM from a listed user but none from others', () => {
    const dm = { channel: 'D1', channel_type: 'im', user: 'U2', ts: '7.0', text: 'hi' }
    expect(routeEvent(deps, dm, 'message')).toEqual({ threadTs: '7.0', rejoin: false, gated: false })
    expect(routeEvent(deps, { ...dm, user: 'U9' }, 'message')).toBeNull()
  })
})

describe('dashboard whitelist at runtime', () => {
  it('lets a DB entry in and out without a restart, and never the bot itself', async () => {
    const store = new Store(':memory:')
    const slack = fakeSlack()
    const sent: string[] = []
    const events = new EventLog()
    const deps: HandlerDeps = {
      store,
      slack,
      orca: {
        sendToBot: async (request) => {
          sent.push(request.subject)
          return { messageId: 'm', chatId: 'chat-x' }
        }
      },
      downloadFiles: async () => ({ paths: [], failed: [] }),
      allowed: combinedWhitelist(loadWhitelist({ ALLOWED_SLACK_USER_IDS: 'UENV' }), store),
      self,
      thinkingStatus: '',
      statusTimer: new ThinkingTimeouts(slack, 0),
      events
    }
    const dm = (user: string, ts: string) => ({ channel: 'D1', channel_type: 'im', user, ts, text: 'hi' })

    expect(routeEvent(deps, dm('UNEW', '1.0'), 'message')).toBeNull()
    expect(await handleSlackEvent(deps, dm('UNEW', '1.0'), 'message')).toBe('ignored')
    expect(events.recent()[0]).toMatchObject({ senderId: 'UNEW', result: 'ignored', reason: 'sender not on the allowlist' })

    store.addWhitelist('user', 'UNEW', 'New person')
    expect(routeEvent(deps, dm('UNEW', '2.0'), 'message')).not.toBeNull()
    expect(await handleSlackEvent(deps, dm('UNEW', '2.0'), 'message')).toBe('sent')
    expect(events.recent()[0]).toMatchObject({ senderId: 'UNEW', result: 'sent' })

    store.removeWhitelist('user', 'UNEW')
    expect(await handleSlackEvent(deps, dm('UNEW', '3.0'), 'message')).toBe('ignored')
    expect(await handleSlackEvent(deps, dm('UENV', '4.0'), 'message')).toBe('sent')

    store.addWhitelist('bot', 'BSELF', null)
    store.addWhitelist('user', 'UBOT', null)
    store.addWhitelist('app', 'ASELF', null)
    const own = { ...dm('UBOT', '5.0'), bot_id: 'BSELF', app_id: 'ASELF' }
    expect(await handleSlackEvent(deps, own, 'message')).toBe('ignored')
    expect(await handleSlackEvent(deps, { ...own, user: undefined, subtype: 'bot_message', ts: '6.0' }, 'message')).toBe('ignored')
    expect(sent).toHaveLength(2)
    expect(events.recent()[0]!.ts).toBe('4.0')
  })
})
