import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startDashboard, serverPort } from '../src/dashboard.js'
import { askDecision, type DecisionConfig, type DecisionRequest } from '../src/decision.js'
import { EventLog } from '../src/events.js'
import { ReplyGate } from '../src/gate.js'
import { Store } from '../src/store.js'
import { slackAttach } from '../src/tools-files.js'
import { fakeSlack } from './fakes.js'
import { makeContext, tempLimits } from './fake-web.js'

// Node's own fetch against a local server: a fake fetch would not follow a redirect either way.

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

/** Answers every request with a redirect to /elsewhere, which would accept it. */
async function redirecting() {
  const seen: string[] = []
  const server = createServer((req, res) => {
    req.resume()
    seen.push(req.url!)
    if (req.url === '/elsewhere') {
      res.end(JSON.stringify({ shouldReply: true }))
    } else {
      res.writeHead(307, { location: '/elsewhere' }).end()
    }
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

const request: DecisionRequest = {
  botName: 'demo-bot', botUserId: 'UBOT', channelId: 'C1', threadTs: '1.0', messageTs: '2.0', senderId: 'U1', isBot: false, text: 'hi', recentMessages: []
}
const decider = (url: string, token: string): DecisionConfig => ({ kind: 'http', url, token, timeoutMs: 0, failOpen: false })

describe('a redirect', () => {
  it('is not followed with the thread and the token for the decision API', async () => {
    const { url, seen } = await redirecting()
    expect(await askDecision(decider(`${url}/decide`, 'token'), request)).toMatchObject({ shouldReply: false, error: expect.any(String) })
    expect(seen).toEqual(['/decide'])
  })

  it('is not followed with the content of an uploaded file', async () => {
    const { url, seen } = await redirecting()
    const files = tempLimits()
    mkdirSync(files.attachRoots[0]!, { recursive: true })
    const path = join(files.attachRoots[0]!, 'a.txt')
    writeFileSync(path, 'text')
    const { ctx, call } = makeContext(
      { 'files.getUploadURLExternal': { upload_url: 'https://files.slack.com/upload', file_id: 'F1' }, 'files.completeUploadExternal': {} },
      { files, fetch: (target, init) => fetch(target.replace('https://files.slack.com', url), init) }
    )
    await expect(slackAttach(ctx, { channel: 'C1', file_path: path })).rejects.toThrow()
    expect(seen).toEqual(['/upload'])
    expect(call.calls.some((c) => c.method === 'files.completeUploadExternal')).toBe(false)
  })
})

describe('a decision token that fetch refuses and quotes in its error', () => {
  it('is neither in the result nor in the dashboard test', async () => {
    const token = 'decider-\ncredential-0123456789'
    const config = decider('http://127.0.0.1:9/', token)
    const result = await askDecision(config, request)
    expect(result.error).toContain('[redacted]')
    expect(result.error).not.toMatch(/decider|credential|0123/)

    const store = new Store(':memory:')
    const server = await startDashboard(
      {
        store, events: new EventLog(), gate: new ReplyGate(config, store), key: 'key', self: { userId: 'UBOT', botId: 'BBOT' }, slack: fakeSlack(),
        envWhitelist: { userIds: new Set(), botIds: new Set(), appIds: new Set() },
        bot: { name: null, teamName: null, teamUrl: null, orcaBotName: 'demo-bot' }
      },
      0
    )
    servers.push(server)
    const res = await fetch(`http://127.0.0.1:${serverPort(server)}/api/gate/test`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-orca-slack-key': 'key' }, body: '{"text":"hi"}'
    })
    const text = await res.text()
    expect(text).toContain('[redacted]')
    expect(text).not.toMatch(/decider|credential|0123/)
  })
})
