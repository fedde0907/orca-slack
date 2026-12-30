import { redactSecrets, type Secrets } from './log.js'

/** The error text a tool returns: Slack's code when it has one, never a token. */
export function errorText(error: unknown, secrets: Secrets): string {
  const detail = (error as { data?: { error?: unknown } } | null)?.data?.error
  const message = error instanceof Error ? error.message : String(error)
  const text = typeof detail === 'string' && !message.includes(detail) ? `${message} (${detail})` : message
  return redactSecrets(text, secrets)
}
