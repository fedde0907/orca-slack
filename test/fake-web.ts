import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Fetch, type FileLimits, SlackContext } from '../src/slack-context.js'
import { type SlackCall, type SlackResult, withRetry } from '../src/slack-web.js'

export type WebCall = { method: string; args: Record<string, unknown> }
type Handler = SlackResult | ((args: Record<string, unknown>) => SlackResult | Promise<SlackResult>)

/** An error shaped like WebClient's platform error. */
export function platformError(code: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code, ...extra }
  })
}

export function rateLimitError(retryAfter = 1) {
  return Object.assign(new Error('A rate limit was exceeded'), { code: 'slack_webapi_rate_limited_error', retryAfter })
}

export function fakeCall(handlers: Record<string, Handler>): SlackCall & { calls: WebCall[] } {
  const calls: WebCall[] = []
  const call = (async (method: string, args: Record<string, unknown> = {}) => {
    calls.push({ method, args })
    const handler = handlers[method]
    if (handler === undefined) {
      throw new Error(`fake Slack: no handler for ${method}`)
    }
    return typeof handler === 'function' ? await handler(args) : handler
  }) as SlackCall & { calls: WebCall[] }
  call.calls = calls
  return call
}

export const IDENTITY = { user_id: 'UBOT', bot_id: 'BBOT', url: 'https://example.slack.com/' }

export function tempLimits(overrides: Partial<FileLimits> = {}): FileLimits {
  const base = mkdtempSync(join(tmpdir(), 'slack-mcp-test-'))
  return {
    downloadDir: join(base, 'downloads'),
    downloadRoots: [],
    attachRoots: [join(base, 'work')],
    botRoots: [],
    protectedFiles: [],
    maxDownloadBytes: 1024,
    maxAttachBytes: 1024,
    ...overrides
  }
}

export function makeContext(
  handlers: Record<string, Handler>,
  options: { fetch?: Fetch; files?: FileLimits; userCall?: SlackCall; now?: number } = {}
) {
  const call = fakeCall({ 'auth.test': IDENTITY, ...handlers })
  const ctx = new SlackContext({
    call: withRetry(call, { sleep: async () => {} }),
    userCall: options.userCall ?? null,
    fetch: options.fetch,
    files: options.files ?? tempLimits(),
    now: () => options.now ?? 1_765_000_000_000,
    sleep: async () => {}
  })
  return { ctx, call }
}
