import { inspect } from 'node:util'
import { LogLevel, type Logger } from '@slack/bolt'
import { redactTokens } from './slack-web.js'

export type Secrets = readonly (string | null | undefined)[]

const SECRET_KEYS = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'SLACK_USER_TOKEN', 'GEMINI_API_KEY', 'DECISION_API_TOKEN']

/** Known before the settings are checked, so an error about a setting is covered too. */
export function secretsFrom(env: NodeJS.ProcessEnv): string[] {
  return SECRET_KEYS.flatMap((key) => env[key]?.trim() || [])
}

/** A shorter piece says too little about a secret, and would hit ordinary words. */
const PIECE = 8

/** The secret as it is and as JSON or a URL would print it. */
function spellings(secret: string): Set<string> {
  return new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])
}

/** Drops the given secrets, also cut short or escaped, and anything shaped like a Slack token. */
export function redactSecrets(text: string, secrets: Secrets): string {
  const hit = new Uint8Array(text.length)
  for (const secret of secrets) {
    for (const spelling of secret ? spellings(secret) : []) {
      const size = Math.min(PIECE, spelling.length)
      for (let i = 0; i + size <= spelling.length; i++) {
        const piece = spelling.slice(i, i + size)
        for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
          hit.fill(1, at, at + size)
        }
      }
    }
  }
  let out = ''
  for (let i = 0; i < text.length; i++) {
    out += !hit[i] ? text[i] : hit[i - 1] ? '' : '[redacted]'
  }
  return redactTokens(out)
}

/** Slack's libraries log whole error objects, which can hold the request and its token. Always stderr: stdout is MCP's. */
export function redactingLogger(secrets: Secrets, write = (line: string) => console.error(line)): Logger {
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
