import { webApi, type Logger } from '@slack/bolt'

/** One Slack Web API method call; tests pass a fake, the MCP server wraps WebClient.apiCall. */
export type SlackCall = (method: string, args?: Record<string, unknown>) => Promise<SlackResult>
export type SlackResult = Record<string, any>

/** The Bot Token Scope each method needs, used when Slack does not name it in `needed`. */
export const METHOD_SCOPES: Record<string, string> = {
  'auth.test': '(none)',
  'conversations.list': 'channels:read, groups:read',
  'users.conversations': 'channels:read, groups:read',
  'conversations.info': 'channels:read, groups:read, im:read or mpim:read',
  'conversations.history': 'channels:history, groups:history, im:history or mpim:history',
  'conversations.replies': 'channels:history, groups:history, im:history or mpim:history',
  'conversations.open': 'im:write',
  'conversations.canvases.create': 'canvases:write',
  'canvases.create': 'canvases:write',
  'users.list': 'users:read',
  'users.info': 'users:read',
  'bots.info': 'users:read',
  'chat.postMessage': 'chat:write',
  'chat.scheduleMessage': 'chat:write',
  'chat.update': 'chat:write',
  'chat.delete': 'chat:write',
  'chat.scheduledMessages.list': 'chat:write',
  'chat.deleteScheduledMessage': 'chat:write',
  'reactions.add': 'reactions:write',
  'reactions.remove': 'reactions:write',
  'pins.add': 'pins:write',
  'pins.remove': 'pins:write',
  'files.info': 'files:read',
  'files.getUploadURLExternal': 'files:write',
  'files.completeUploadExternal': 'files:write',
  'search.messages': 'search:read'
}

/** A Slack refusal with its error code; the message never carries a token. */
export class SlackApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly method: string
  ) {
    super(message)
    this.name = 'SlackApiError'
  }
}

export function slackErrorCode(error: unknown): string | null {
  if (error instanceof SlackApiError) {
    return error.code
  }
  const code = (error as { data?: { error?: unknown } } | null)?.data?.error
  return typeof code === 'string' ? code : null
}

function isRateLimited(error: unknown): number | null {
  const e = error as { code?: string; retryAfter?: number; data?: { error?: string } } | null
  if (e?.code === 'slack_webapi_rate_limited_error' || e?.data?.error === 'ratelimited') {
    return typeof e.retryAfter === 'number' && e.retryAfter >= 0 ? e.retryAfter : 1
  }
  return null
}

/** Removes anything that looks like a Slack token from text that may reach the caller or a log. */
export function redactTokens(text: string): string {
  return text.replace(/xox[a-z]-[A-Za-z0-9-]+/gi, 'xox?-[redacted]').replace(/xapp-[A-Za-z0-9-]+/gi, 'xapp-[redacted]')
}

/** Turns a WebClient error into a short message; missing_scope names the exact scope to add. */
export function toSlackApiError(method: string, error: unknown): SlackApiError {
  if (error instanceof SlackApiError) {
    return error
  }
  const data = (error as { data?: { error?: unknown; needed?: unknown; provided?: unknown } } | null)?.data
  const code = typeof data?.error === 'string' ? data.error : null
  if (code === 'missing_scope') {
    const needed = typeof data?.needed === 'string' && data.needed ? data.needed : METHOD_SCOPES[method] ?? 'unknown'
    const kind = method === 'search.messages' ? 'User Token Scope' : 'Bot Token Scope'
    return new SlackApiError(
      `Slack refused ${method}: missing_scope. Add the ${kind} "${needed}" under OAuth & Permissions in the Slack app, then reinstall the app to the workspace.`,
      code,
      method
    )
  }
  if (code) {
    return new SlackApiError(`Slack refused ${method}: ${code}`, code, method)
  }
  const rateLimited = isRateLimited(error)
  if (rateLimited !== null) {
    return new SlackApiError(`Slack rate-limited ${method}; try again in ${rateLimited}s`, 'ratelimited', method)
  }
  const raw = error instanceof Error ? error.message : String(error)
  return new SlackApiError(`Slack ${method} failed: ${redactTokens(raw).slice(0, 300)}`, 'request_failed', method)
}

export type RetryOptions = { attempts?: number; maxWaitSeconds?: number; sleep?: (ms: number) => Promise<void> }

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Retries 429s after Slack's Retry-After (capped), then gives up with a ratelimited SlackApiError. */
export function withRetry(call: SlackCall, options: RetryOptions = {}): SlackCall {
  const attempts = options.attempts ?? 3
  const maxWait = options.maxWaitSeconds ?? 30
  const wait = options.sleep ?? sleep
  return async (method, args = {}) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call(method, args)
      } catch (error) {
        const retryAfter = isRateLimited(error)
        if (retryAfter === null || attempt >= attempts) {
          throw toSlackApiError(method, error)
        }
        await wait(Math.min(retryAfter, maxWait) * 1000)
      }
    }
  }
}

/** Rate limits are handled by withRetry so tests and the scanner see them; errors never carry the request. */
export function slackCallFrom(token: string, logger?: Logger): SlackCall {
  const client = new webApi.WebClient(token, {
    rejectRateLimitedCalls: true,
    retryConfig: { retries: 2 },
    attachOriginalToWebAPIRequestError: false,
    ...(logger ? { logger } : { logLevel: webApi.LogLevel.ERROR })
  })
  return withRetry(async (method, args) => (await client.apiCall(method, args)) as SlackResult)
}

/** Follows cursor pagination up to maxPages. */
export async function paginate(
  call: SlackCall,
  method: string,
  args: Record<string, unknown>,
  key: string,
  maxPages = 20
): Promise<any[]> {
  const items: any[] = []
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const res = await call(method, { ...args, ...(cursor ? { cursor } : {}) })
    items.push(...((res[key] as unknown[]) ?? []))
    cursor = res.response_metadata?.next_cursor || undefined
    if (!cursor) {
      break
    }
  }
  return items
}

/** Runs fn over items with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  const pending = items.entries()
  const worker = async () => {
    for (const [index, item] of pending) {
      out[index] = await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, limit) }, worker))
  return out
}
