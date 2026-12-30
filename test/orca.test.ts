import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  OrcaCliError,
  OrcaClient,
  parseBotChats,
  parseSendOutput,
  pickNewChat,
  type Exec
} from '../src/orca.js'

const SESSION = '00000000-0000-4000-8000-000000000001'

// Shapes printed by `orca orchestration send --json --full` (printResult of the RPC envelope).
const fullSend = JSON.stringify(
  {
    id: 'rpc-1',
    ok: true,
    result: {
      message: { id: 'msg_abc', to_handle: `orca_session_id:${SESSION}`, subject: 's' },
      next: 'demo-bot answers by mail.'
    },
    _meta: { runtimeId: 'rt' }
  },
  null,
  2
)

// Shape printed by `orca bot chats --bot demo-bot --json`.
const chats = JSON.stringify({
  id: 'rpc-2',
  ok: true,
  result: {
    bot: 'demo-bot',
    chats: [
      { id: 'home-id', title: 'Home', lastActivityAt: 5_000, home: true, homeOf: 'owner', self: false, closed: false },
      { id: SESSION, title: 'Slack message 0123456789ab', lastActivityAt: 4_000, home: false, self: false, closed: false },
      { id: 'old', title: 'Slack message 0123456789ab', lastActivityAt: 10, home: false, self: false, closed: true }
    ]
  }
})

describe('orca CLI output parsing', () => {
  it('reads the chat a send landed in from --full output', () => {
    expect(parseSendOutput(fullSend)).toEqual({ messageId: 'msg_abc', chatId: SESSION })
  })

  it('accepts the concise receipt, which names no chat', () => {
    const concise = JSON.stringify({ ok: true, result: { messageId: 'msg_x', next: 'n' } })
    expect(parseSendOutput(concise)).toEqual({ messageId: 'msg_x', chatId: null })
  })

  it('turns ok:false into an OrcaCliError with its code', () => {
    const failed = JSON.stringify({ ok: false, error: { code: 'bot_not_found', message: 'No bot' } })
    expect(() => parseSendOutput(failed, '', 1)).toThrow(OrcaCliError)
    expect(() => parseSendOutput('not json', 'boom', 1)).toThrow(/boom/)
    const status = JSON.stringify({ ok: true, result: { recorded: { item: 3, bot: 'demo-bot' } } })
    expect(() => parseSendOutput(status)).toThrow(/status/)
  })

  it('finds the new chat by its title among open chats', () => {
    const rows = parseBotChats(chats)
    expect(rows).toHaveLength(3)
    expect(pickNewChat(rows, 'Slack message 0123456789ab', 3_000)).toBe(SESSION)
    expect(pickNewChat(rows, 'Slack message ffffffffffff', 3_000)).toBeNull()
  })
})

describe('OrcaClient.sendToBot', () => {
  function fakeExec(outputs: Record<string, string>) {
    const calls: string[][] = []
    let body = ''
    const exec: Exec = async (_file, args) => {
      calls.push(args)
      const bodyFile = args[args.indexOf('--body-file') + 1]
      if (args[0] === 'orchestration') body = readFileSync(bodyFile!, 'utf8')
      return { stdout: outputs[args[0]!] ?? '', stderr: '', code: 0 }
    }
    return { exec, calls, body: () => body }
  }

  it('opens a new chat with --chat new and reads its id from the receipt', async () => {
    const fake = fakeExec({ orchestration: fullSend })
    const client = new OrcaClient('orca', 'demo-bot', fake.exec)
    const receipt = await client.sendToBot({
      body: 'hello body',
      chatId: null
    })
    expect(receipt.chatId).toBe(SESSION)
    expect(fake.calls[0]).toEqual([
      'orchestration', 'send', '--to', 'bot:demo-bot', '--chat', 'new', '--type', 'question',
      '--subject', expect.stringMatching(/^Slack message [0-9a-f]{12}$/), '--body-file', expect.any(String), '--json', '--full',
      '--from', 'orca-slack'
    ])
    expect(fake.body()).toBe('hello body')
  })

  it('falls back to orca bot chats when the receipt names no chat', async () => {
    const concise = JSON.stringify({ ok: true, result: { messageId: 'msg_x' } })
    const calls: string[][] = []
    const exec: Exec = async (_file, args) => {
      calls.push(args)
      const subject = calls[0]![calls[0]!.indexOf('--subject') + 1]!
      return { stdout: args[0] === 'bot' ? chats.replace('Slack message 0123456789ab', subject) : concise, stderr: '', code: 0 }
    }
    const client = new OrcaClient('orca', 'demo-bot', exec, () => 4_500)
    const receipt = await client.sendToBot({
      body: 'b',
      chatId: null
    })
    expect(receipt.chatId).toBe(SESSION)
    expect(calls[1]).toEqual(['bot', 'chats', '--bot', 'demo-bot', '--json'])
  })

  it('sends a known thread to its chat', async () => {
    const fake = fakeExec({ orchestration: fullSend })
    const client = new OrcaClient('orca', 'demo-bot', fake.exec)
    await client.sendToBot({ body: 'b', chatId: SESSION })
    expect(fake.calls[0]![fake.calls[0]!.indexOf('--chat') + 1]).toBe(SESSION)
    expect(fake.calls[0]!.slice(-2)).toEqual(['--from', 'orca-slack'])
  })

  it('passes ORCA_FROM as --from when set', async () => {
    const fake = fakeExec({ orchestration: fullSend })
    const client = new OrcaClient('orca', 'demo-bot', fake.exec, Date.now, 'term_abc')
    await client.sendToBot({ body: 'b', chatId: SESSION })
    expect(fake.calls[0]!.slice(-2)).toEqual(['--from', 'term_abc'])
  })
})
