import type { SlackApi } from '../src/slack-api.js'

export type Call = { method: string; args: unknown }

export function fakeSlack(overrides: Partial<SlackApi> = {}): SlackApi & { calls: Call[] } {
  const calls: Call[] = []
  const record =
    <T>(method: string, result: T) =>
    async (args: unknown) => {
      calls.push({ method, args })
      return result
    }
  return {
    calls,
    assistant: { threads: { setStatus: record('setStatus', { ok: true }) } },
    postMessage: record('postMessage', { ts: '200.000' }),
    replies: record('replies', { messages: [] }),
    userName: async () => 'Alice',
    channelName: async () => 'general',
    ...overrides
  }
}
