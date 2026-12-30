import type { Fetch } from './slack-context.js'

/** The bot token is only ever sent to https://*.slack.com. */
export function isSlackFileHost(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    (url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com')) &&
    !url.username &&
    !url.password &&
    (url.port === '' || url.port === '443')
  )
}

const MAX_REDIRECTS = 3
const DOWNLOAD_TIMEOUT_MS = 60_000

/** GET with the bot token, following redirects by hand so the token never goes to another host. */
export async function fetchWithToken(doFetch: Fetch, start: string, token: string): Promise<Response> {
  let url = start
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isSlackFileHost(url)) {
      throw new Error('Refusing to send the bot token to a non-Slack host')
    }
    const res = await doFetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual', signal })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) {
        throw new Error(`Slack answered ${res.status} without a location`)
      }
      url = new URL(location, url).href
      continue
    }
    return res
  }
  throw new Error('Too many redirects while downloading the file')
}

/** Slack answers a file it will not give with a sign-in page and HTTP 200. */
export function isSignInPage(res: Response, mimetype: unknown): boolean {
  return (res.headers.get('content-type') ?? '').includes('text/html') && !String(mimetype ?? '').includes('html')
}

export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) {
    throw new Error(`File is ${declared} bytes, over the ${max}-byte download limit (SLACK_DOWNLOAD_MAX_BYTES)`)
  }
  if (!res.body) {
    return new Uint8Array(await res.arrayBuffer())
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new Error(`File is over the ${max}-byte download limit (SLACK_DOWNLOAD_MAX_BYTES)`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
