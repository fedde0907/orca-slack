import { inspect } from 'node:util'
import { LogLevel, type Logger } from '@slack/bolt'
import { redactTokens } from './slack-web.js'

/** Drops the given secrets and anything shaped like a Slack token. */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret) {
      out = out.split(secret).join('[redacted]')
    }
  }
  return redactTokens(out)
}

/** Slack's libraries log whole error objects, which can hold the request and its token. Always stderr: stdout is MCP's. */
export function redactingLogger(secrets: readonly (string | null | undefined)[], write = (line: string) => console.error(line)): Logger {
  const line = (level: string) => (...parts: unknown[]) => {
    const text = parts.map((part) => (typeof part === 'string' ? part : part instanceof Error ? part.message : inspect(part))).join(' ')
    write(redactSecrets(`[orca-slack] ${level} ${text}`, secrets))
  }
  return {
    debug: () => {},
    info: () => {},
    warn: line('warn'),
    error: line('error'),
    setLevel: () => {},
    getLevel: () => LogLevel.WARN,
    setName: () => {}
  }
}
