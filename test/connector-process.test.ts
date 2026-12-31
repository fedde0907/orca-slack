import { existsSync, readFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildProgram, startConnector, until } from './fake-slack-server.js'

// Starts the program itself: what index.ts connects to what is not visible to a test that calls the parts.

let program: ReturnType<typeof buildProgram>
beforeAll(() => {
  program = buildProgram()
}, 60_000)
afterAll(() => program?.remove())

type Options = Parameters<typeof startConnector>[1]
async function withConnector(options: Options, run: (connector: Awaited<ReturnType<typeof startConnector>>) => Promise<void>) {
  const connector = await startConnector(program.dir, options)
  try {
    await run(connector)
  } finally {
    await connector.stop()
  }
}

const SECRETS = {
  SLACK_BOT_TOKEN: 'bot-credential-for-tests',
  SLACK_APP_TOKEN: 'app-credential-for-tests',
  DECISION_API_URL: 'http://127.0.0.1:9/decide',
  DECISION_API_TOKEN: 'decider-credential-for-tests'
}
const TIMEOUT = 60_000

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('starting the connector', () => {
  it('keeps the tokens out of what it prints when Slack refuses and it stops', { timeout: TIMEOUT }, async () => {
    const error = `refused ${SECRETS.SLACK_BOT_TOKEN} ${SECRETS.SLACK_APP_TOKEN} ${SECRETS.DECISION_API_TOKEN}`
    await withConnector({ env: SECRETS, answer: (method) => (method === 'auth.test' ? { ok: false, error } : undefined) }, async (connector) => {
      await connector.exited
      expect(connector.exitCode()).toBe(1)
      expect(connector.output()).toContain('stopped: An API error occurred: refused [redacted] [redacted] [redacted]')
      expect(connector.output()).not.toContain('credential')
    })
  })

  it('keeps the tokens out of what the Slack library logs while it retries', { timeout: TIMEOUT }, async () => {
    await withConnector({ env: { ...SECRETS, FAKE_NETWORK_ERROR: '1' } }, async (connector) => {
      await until('the library to log the failure', () => connector.output().includes('cannot connect'))
      expect(connector.output()).toContain('Bearer [redacted]')
      expect(connector.output()).not.toContain('credential')
    })
  })

  it('refuses a token with a line break, naming the setting and not the value', { timeout: TIMEOUT }, async () => {
    await withConnector({ env: { ...SECRETS, DECISION_API_TOKEN: 'decider-\ncredential' } }, async (connector) => {
      await connector.exited
      expect(connector.exitCode()).toBe(1)
      expect(connector.output()).toContain('stopped: DECISION_API_TOKEN holds a line break')
      expect(connector.output()).not.toMatch(/decider-|credential/)
    })
  })
})

// The stand-in for Orca's CLI is a script with a #! line.
describe.skipIf(process.platform === 'win32').concurrent('messages around a lost connection', () => {
  const base = { channel: 'CDEMO', channel_type: 'channel', user: 'UALICE' }
  const mention = { ...base, type: 'app_mention', ts: '1700000000.000100', text: '<@UBOT> plan the picnic' }
  const followUp = { ...base, type: 'message', ts: '1700000001.000100', thread_ts: mention.ts, text: 'and bring a blanket' }

  async function afterMention(options: Options, run: (connector: Awaited<ReturnType<typeof startConnector>>) => Promise<void>) {
    await withConnector(options, async (connector) => {
      await connector.connected()
      connector.onAck((id) => connector.settle(id))
      connector.send('mention', mention)
      await until('the mention to reach Orca', () => connector.sentToOrca().length === 1)
      await run(connector)
      // One thread goes in order, so a second copy would be there before this one.
      await until('an open connection', connector.open)
      connector.send('last', { ...followUp, ts: '1700000009.000100', text: 'that is all' })
      await until('the last message to reach Orca', () => connector.sentToOrca().some((sent) => sent.body.includes('that is all')))
      const followUps = connector.sentToOrca().filter((sent) => sent.body.includes('bring a blanket'))
      expect(followUps).toHaveLength(1)
      expect(followUps[0]!.args).toContain('chat-1')
    })
  }

  it('hands Orca the message, and neither secrets nor Slack data in the environment or on the command line', { timeout: TIMEOUT }, async () => {
    await withConnector({ env: { SLACK_USER_TOKEN: 'user-credential', GEMINI_API_KEY: 'gemini-credential', DECISION_API_TOKEN: 'decider-credential' } }, async (connector) => {
      await connector.connected()
      connector.send('mention', mention)
      connector.send('dm', { ...base, type: 'message', channel: 'DDEMO', channel_type: 'im', ts: '1700000002.000100', text: 'bring a blanket' })
      await until('both to reach Orca', () => connector.sentToOrca().length === 2)
      for (const { args, env, body } of connector.sentToOrca()) {
        expect(body).toMatch(/UALICE[^]*(picnic|blanket)/)
        expect(args.join(' ')).not.toMatch(/DEMO|UALICE|17000000|picnic|blanket/)
        expect(env.filter((name) => /^(SLACK|GEMINI|DECISION)_/.test(name))).toEqual([])
      }
    })
  })

  it('keeps a token in an error out of the log, the dashboard and the notice in Slack', { timeout: TIMEOUT }, async () => {
    const port = await freePort()
    const env = { ...SECRETS, DASHBOARD_PORT: String(port), FAKE_ORCA_ERROR: `cannot use ${SECRETS.SLACK_BOT_TOKEN.slice(0, 15)}` }
    await withConnector({ env }, async (connector) => {
      await until('the dashboard', () => connector.output().includes('dashboard: http'))
      connector.send('mention', mention)
      await until('the notice in Slack', () => connector.posts.length === 1)
      const events = async () => {
        const key = readFileSync(join(connector.home, '.orca-slack', 'dashboard-key'), 'utf8').trim()
        return (await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { 'x-orca-slack-key': key } })).text()
      }
      await expect.poll(events, { timeout: 30_000 }).toContain('cannot use [redacted]')
      expect(connector.output()).toContain('cannot use [redacted]')
      expect(decodeURIComponent(connector.posts[0]!)).toContain('Could not pass this message to Orca.')
      expect((await events()) + connector.output() + connector.posts[0]).not.toContain('credential')
    })
  })

  it("passes a message on once when its attachments would be saved in a bot's home", { timeout: TIMEOUT }, async () => {
    await withConnector({ env: { DOWNLOAD_DIR: '~/.orca/bots/demo/in' }, resend: true }, async (connector) => {
      await connector.connected()
      connector.send('mention', { ...mention, files: [{ id: 'F1', name: 'plan.txt', url_private: 'https://files.slack.com/a' }] })
      await until('the message to reach Orca', () => connector.sentToOrca().length > 0)
      connector.askToReconnect()
      await until('the second delivery to be confirmed', () => connector.acked.filter((id) => id === 'mention').length >= 2)
      expect(connector.sentToOrca()).toHaveLength(1)
      expect(connector.sentToOrca()[0]!.body).toContain('Attachments not downloaded: plan.txt')
      expect(connector.sentToOrca()[0]!.body).toContain("DOWNLOAD_DIR leads into a bot's home folder")
      expect(connector.output()).toContain('so attachments are not saved')
      expect(connector.output()).toContain('were not saved: DOWNLOAD_DIR')
      expect(connector.posts).toEqual([])
      expect(existsSync(join(connector.home, '.orca'))).toBe(false)
    })
  })

  for (const resend of [true, false]) {
    it(`passes on once what arrives when it can no longer confirm it, ${resend ? 'and Slack sends it again' : 'even if Slack never sends it again'}`, { timeout: TIMEOUT }, async () => {
      await afterMention({ resend }, async (connector) => {
        connector.askToReconnect()
        connector.send('follow-up', followUp)
        await until('a new connection', () => connector.connections() === 2)
        if (resend) {
          await until('the second delivery to be confirmed', () => connector.acked.includes('follow-up'))
        }
        await until('the follow-up to reach Orca', () => connector.sentToOrca().length >= 2)
        expect(connector.acked.includes('follow-up')).toBe(resend)
      })
    })
  }

  it('passes on once what it confirmed when the confirmation got lost', { timeout: TIMEOUT }, async () => {
    await afterMention({ resend: true }, async (connector) => {
      let lost = false
      connector.onAck((id) => {
        if (lost) {
          connector.settle(id)
        } else {
          lost = true
          connector.cut()
        }
      })
      connector.send('follow-up', followUp)
      await until('the second delivery to be confirmed', () => connector.acked.filter((id) => id === 'follow-up').length === 2)
      await until('the follow-up to reach Orca', () => connector.sentToOrca().length >= 2)
    })
  })

  it('finishes passing on a confirmed message when the connection drops meanwhile', { timeout: TIMEOUT }, async () => {
    await afterMention({ orcaDelayMs: 500 }, async (connector) => {
      connector.onAck(() => connector.cut())
      connector.send('follow-up', followUp)
      await until('the follow-up to reach Orca', () => connector.sentToOrca().length >= 2)
    })
  })

  it('passes on what Slack held while nobody was connected', { timeout: TIMEOUT }, async () => {
    await afterMention({}, async (connector) => {
      connector.cut()
      connector.hold('follow-up', followUp)
      await until('the held message to reach Orca', () => connector.sentToOrca().length >= 2)
    })
  })
})
