import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleSlackEvent, type HandlerDeps } from '../src/handler.js'
import { OrcaCliError, type SendToBot } from '../src/orca.js'
import { ThinkingTimeouts } from '../src/status.js'
import { EventLog } from '../src/events.js'
import { Store } from '../src/store.js'
import { slackLeaveThread, slackReply } from '../src/tools.js'
import { fakeSlack } from './fakes.js'
import { makeContext } from './fake-web.js'

function setup(
  send: (request: SendToBot) => Promise<{ messageId: string; chatId: string | null }>,
  timeoutMs = 180_000
) {
  const store = new Store(':memory:')
  const slack = fakeSlack()
  const statusTimer = new ThinkingTimeouts(slack, timeoutMs)
  const sent: SendToBot[] = []
  const deps: HandlerDeps = {
    store,
    slack,
    orca: {
      sendToBot: async (request) => {
        sent.push(request)
        return send(request)
      }
    },
    downloadFiles: async () => ({ paths: ['/tmp/x/1-a.png'], failed: [] }),
    allowed: { userIds: new Set(['U1']), botIds: new Set(['BBUILD']), appIds: new Set() },
    self: { userId: 'UBOT', botId: 'BSELF' },
    thinkingStatus: 'Thinking...',
    statusTimer
  }
  return { store, slack, sent, deps, statusTimer }
}

const mention = { channel: 'C1', channel_type: 'channel', user: 'U1', ts: '1.0', text: '<@UBOT> hi' }

afterEach(() => {
  vi.useRealTimers()
})

const statuses = (slack: ReturnType<typeof fakeSlack>) =>
  slack.calls
    .filter((call) => call.method === 'setStatus')
    .map((call) => (call.args as { status: string }).status)

describe('handleSlackEvent', () => {
  it('relays a bot_message with no user, named by the bot', async () => {
    const { sent, deps } = setup(async () => ({ messageId: 'm', chatId: 'chat-b' }))
    const fromBot = {
      type: 'message',
      subtype: 'bot_message',
      channel: 'D1',
      channel_type: 'im',
      bot_id: 'BBUILD',
      username: 'build-bot',
      ts: '9.0',
      text: 'build finished'
    }
    expect(await handleSlackEvent(deps, fromBot, 'message')).toBe('sent')
    expect(sent[0]!.body).toContain('build-bot (BBUILD)')
    expect(sent[0]!.body).toContain('build finished')
    const own = { ...fromBot, ts: '9.5', bot_id: 'BSELF', user: 'UBOT' }
    expect(await handleSlackEvent(deps, own, 'message')).toBe('ignored')
  })

  it('clears the thinking status when no reply comes in time, restarting on each new event', async () => {
    vi.useFakeTimers()
    const { slack, deps, statusTimer } = setup(async () => ({ messageId: 'm', chatId: 'chat-a' }), 1_000)
    await handleSlackEvent(deps, mention, 'app_mention')
    await vi.advanceTimersByTimeAsync(600)
    const reply = { ...mention, ts: '2.0', thread_ts: '1.0', text: 'and?' }
    await handleSlackEvent(deps, reply, 'message')
    await vi.advanceTimersByTimeAsync(600)
    expect(statuses(slack)).toEqual(['Thinking...', 'Thinking...'])
    await vi.advanceTimersByTimeAsync(400)
    expect(statuses(slack)).toEqual(['Thinking...', 'Thinking...', ''])
    expect(slack.calls.at(-1)!.args).toEqual({ channel_id: 'C1', thread_ts: '1.0', status: '' })
    expect(statusTimer.pending).toBe(0)
  })

  it('shows the thinking status, opens a chat, then reuses it in the thread', async () => {
    const { store, slack, sent, deps } = setup(async () => ({ messageId: 'm', chatId: 'chat-a' }))
    expect(await handleSlackEvent(deps, mention, 'app_mention')).toBe('sent')
    expect(slack.calls[0]).toEqual({
      method: 'setStatus',
      args: { channel_id: 'C1', thread_ts: '1.0', status: 'Thinking...' }
    })
    expect(sent[0]!.chatId).toBeNull()
    expect(sent[0]!.body).toContain('Alice (U1)')
    expect(sent[0]!.body).toContain('/tmp/x/1-a.png')
    expect(sent[0]!.body).toContain('slack_reply(channel="C1", thread_ts="1.0"')
    expect(store.getChatId('C1', '1.0')).toBe('chat-a')

    const reply = { ...mention, ts: '2.0', thread_ts: '1.0', text: 'and then?' }
    expect(await handleSlackEvent(deps, reply, 'message')).toBe('sent')
    expect(sent[1]!.chatId).toBe('chat-a')
    expect(await handleSlackEvent(deps, reply, 'message')).toBe('duplicate')
    expect(slack.calls.some((call) => call.method === 'postMessage')).toBe(false)
  })

  it('starts a new chat when the mapped one refuses mail', async () => {
    const { store, sent, deps } = setup(async (request) => {
      if (request.chatId === 'closed') throw new OrcaCliError('chat closed', 'bot_chat_closed')
      return { messageId: 'm', chatId: 'chat-new' }
    })
    store.join('C1', '1.0', 'closed')
    const reply = { ...mention, ts: '3.0', thread_ts: '1.0', text: 'x' }
    expect(await handleSlackEvent(deps, reply, 'message')).toBe('sent')
    expect(sent.map((request) => request.chatId)).toEqual(['closed', null])
    expect(store.getChatId('C1', '1.0')).toBe('chat-new')
  })

  it('keeps a reply that arrives while the first message is still being passed on', async () => {
    let finish = () => {}
    const taken = new Promise<void>((resolve) => (finish = resolve))
    const { sent, deps } = setup(async () => {
      await taken
      return { messageId: 'm', chatId: 'chat-a' }
    })
    const first = handleSlackEvent(deps, mention, 'app_mention')
    const second = handleSlackEvent(deps, { ...mention, ts: '2.0', thread_ts: '1.0', text: 'and shorter' }, 'message')
    finish()
    expect(await Promise.all([first, second])).toEqual(['sent', 'sent'])
    expect(sent.map((request) => request.chatId)).toEqual([null, 'chat-a'])
  })

  it('returns to a left DM thread on a mention only', async () => {
    const { store, deps } = setup(async () => ({ messageId: 'm', chatId: 'chat-d' }))
    const dm = { channel: 'D1', channel_type: 'im', user: 'U1', thread_ts: '1.0' }
    store.leave('D1', '1.0')
    expect(await handleSlackEvent(deps, { ...dm, ts: '2.0', text: 'hello?' }, 'message')).toBe('ignored')
    expect(await handleSlackEvent(deps, { ...dm, ts: '3.0', text: '<@UBOT> back please' }, 'message')).toBe('sent')
    expect(await handleSlackEvent(deps, { ...dm, ts: '4.0', text: 'and this' }, 'message')).toBe('sent')
  })

  it('clears the status and says so when Orca cannot be reached', async () => {
    const { slack, deps } = setup(async () => {
      throw new OrcaCliError("Orca isn't running right now.")
    })
    expect(await handleSlackEvent(deps, mention, 'app_mention')).toBe('failed')
    const statuses = slack.calls.filter((call) => call.method === 'setStatus')
    expect((statuses.at(-1)!.args as { status: string }).status).toBe('')
    const post = slack.calls.find((call) => call.method === 'postMessage')
    expect((post!.args as { text: string }).text).toBe('Could not pass this message to Orca. The connector log has the details.')
  })

  it('stops relaying after slack_leave_thread until the next mention', async () => {
    const { store, slack, sent, deps } = setup(async () => ({ messageId: 'm', chatId: 'chat-a' }))
    await handleSlackEvent(deps, mention, 'app_mention')
    await slackLeaveThread({ slack, store }, { channel: 'C1', thread_ts: '1.0' })
    const reply = { ...mention, ts: '4.0', thread_ts: '1.0', text: 'hello?' }
    expect(await handleSlackEvent(deps, reply, 'message')).toBe('ignored')
    const again = { ...reply, ts: '5.0', text: '<@UBOT> back' }
    expect(await handleSlackEvent(deps, again, 'app_mention')).toBe('sent')
    expect(sent.at(-1)!.chatId).toBe('chat-a')
    expect(store.isParticipating('C1', '1.0')).toBe(true)
  })
})

describe('slack_reply', () => {
  it('posts plain text and clears the status even when posting fails', async () => {
    const store = new Store(':memory:')
    const slack = fakeSlack()
    await slackReply({ slack, store, ctx: makeContext({}).ctx }, { channel: 'C1', thread_ts: '1.0', text: 'done' })
    expect(slack.calls.map((call) => call.method)).toEqual(['postMessage', 'setStatus'])
    expect(slack.calls[0]!.args).toEqual({ channel: 'C1', thread_ts: '1.0', text: 'done' })

    const failing = fakeSlack({
      postMessage: async () => {
        throw new Error('channel_not_found')
      }
    })
    await expect(
      slackReply({ slack: failing, store, ctx: makeContext({}).ctx }, { channel: 'C1', thread_ts: '1.0', text: 'x' })
    ).rejects.toThrow('channel_not_found')
    expect(failing.calls.map((call) => call.method)).toEqual(['setStatus'])
  })
})

describe('event log', () => {
  it('records sent, skipped with the gate reason, failed with the error, and someone not listed once', async () => {
    const { deps, store } = setup(async (request) => {
      if (request.subject.includes('9.0')) {
        throw new Error('orca is closed\nstack')
      }
      return { messageId: 'm', chatId: 'chat-a' }
    })
    const events = new EventLog()
    deps.events = events
    deps.decision = {
      botName: 'demo-bot',
      config: { kind: 'http', url: 'https://decider.example', token: null, timeoutMs: 0, failOpen: true },
      fetch: async () => new Response(JSON.stringify({ shouldReply: false, reason: 'people talking' }))
    }
    expect(await handleSlackEvent(deps, mention, 'app_mention')).toBe('sent')
    expect(await handleSlackEvent(deps, { ...mention, ts: '2.0', thread_ts: '1.0', text: 'ok' }, 'message')).toBe('skipped')
    expect(await handleSlackEvent(deps, { ...mention, ts: '9.0' }, 'app_mention')).toBe('failed')
    const stranger = { ...mention, user: 'U9', ts: '3.0', thread_ts: '1.0' }
    expect(await handleSlackEvent(deps, stranger, 'app_mention')).toBe('ignored')
    expect(await handleSlackEvent(deps, stranger, 'message')).toBe('ignored')
    expect(await handleSlackEvent(deps, stranger, 'app_mention')).toBe('ignored')
    expect(await handleSlackEvent(deps, { ...stranger, ts: '4.0', thread_ts: '77.0', text: 'chatter' }, 'message')).toBe('ignored')
    expect(store.isParticipating('C1', '1.0')).toBe(true)
    expect(events.recent().map((e) => [e.ts, e.result, e.reason])).toEqual([
      ['3.0', 'ignored', 'sender not on the allowlist'],
      ['9.0', 'failed', 'orca is closed'],
      ['2.0', 'skipped', 'people talking'],
      ['1.0', 'sent', null]
    ])
  })
})
