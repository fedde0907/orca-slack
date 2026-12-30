import { describeGate, type Decision, type DecisionConfig } from './decision.js'
import type { Store } from './store.js'

export type GateSettings = { enabled: boolean; threshold: number; failOpen: boolean; criteria: string }
export type GateSettingKey = keyof GateSettings
export type GateOutcome = 'pass' | 'skip' | 'fail-open' | 'fail-closed'

export type GateDecisionRecord = {
  at: number
  channel: string
  channelName: string | null
  threadTs: string
  ts: string
  senderId: string
  senderName: string | null
  text: string
  /** The yes probability; null for the http decider or a failure. */
  p: number | null
  /** The threshold in force for this verdict; null for the http decider. */
  threshold: number | null
  latencyMs: number
  outcome: GateOutcome
  reason: string | null
}

export const GATE_HISTORY_SIZE = 100
export const CRITERIA_MAX = 2000
const TEXT_SNIPPET = 160
const REASON_MAX = 300
const KEYS: readonly GateSettingKey[] = ['enabled', 'threshold', 'failOpen', 'criteria']
const PREFIX = 'gate.'

export class GateSettingsError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

export function outcomeOf(decision: Decision, failOpen: boolean): GateOutcome {
  if (decision.error) {
    return failOpen ? 'fail-open' : 'fail-closed'
  }
  return decision.shouldReply ? 'pass' : 'skip'
}

export function snippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > TEXT_SNIPPET ? `${flat.slice(0, TEXT_SNIPPET - 1)}…` : flat
}

function parseThreshold(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1) {
    throw new GateSettingsError(400, 'threshold must be a number from 0 to 1')
  }
  return Math.round(n * 100) / 100
}

function parseCriteria(value: unknown): string {
  if (typeof value !== 'string') {
    throw new GateSettingsError(400, 'criteria must be a string')
  }
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim()
  if (!text) {
    throw new GateSettingsError(400, 'criteria must not be empty')
  }
  if (text.length > CRITERIA_MAX) {
    throw new GateSettingsError(400, `criteria is longer than ${CRITERIA_MAX} characters`)
  }
  return text
}

function parseFlag(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new GateSettingsError(400, `${name} must be true or false`)
  }
  return value
}

/**
 * The reply gate as it runs: the .env config is the default, dashboard overrides in the settings table win,
 * and every judged follow-up lands in a 100-entry history. Read on every message, so a change applies at once.
 */
export class ReplyGate {
  private readonly history: GateDecisionRecord[] = []

  constructor(
    private readonly base: DecisionConfig | null,
    private readonly store: Store,
    private readonly size = GATE_HISTORY_SIZE
  ) {}

  get mode(): 'gemini' | 'http' | 'off' {
    return this.base?.kind ?? 'off'
  }

  get model(): string | null {
    return this.base?.kind === 'gemini' ? this.base.model : null
  }

  get timeoutMs(): number | null {
    return this.base?.timeoutMs ?? null
  }

  defaults(): GateSettings {
    const base = this.base
    return {
      enabled: base !== null,
      threshold: base?.kind === 'gemini' ? base.threshold : 0.5,
      failOpen: base?.failOpen ?? true,
      criteria: base?.kind === 'gemini' ? base.criteria : ''
    }
  }

  /** Stored overrides that still parse; a hand-edited bad value falls back to the default. */
  private overrides(): Partial<GateSettings> {
    const out: Partial<GateSettings> = {}
    if (!this.base) {
      return out
    }
    for (const key of KEYS) {
      const raw = this.store.getSetting(PREFIX + key)
      if (raw === null) {
        continue
      }
      try {
        const value = JSON.parse(raw) as unknown
        if (key === 'threshold') out.threshold = parseThreshold(value)
        else if (key === 'criteria') out.criteria = parseCriteria(value)
        else out[key] = parseFlag(value, key)
      } catch {
        // ignored: default stays
      }
    }
    if (this.base.kind !== 'gemini') {
      delete out.threshold
      delete out.criteria
    }
    return out
  }

  settings(): GateSettings {
    return { ...this.defaults(), ...this.overrides() }
  }

  overridden(): GateSettingKey[] {
    return Object.keys(this.overrides()) as GateSettingKey[]
  }

  /** The config the next decision uses; null when the gate is off. */
  config(): DecisionConfig | null {
    const base = this.base
    if (!base) {
      return null
    }
    const s = this.settings()
    if (!s.enabled) {
      return null
    }
    return base.kind === 'gemini'
      ? { ...base, failOpen: s.failOpen, threshold: s.threshold, criteria: s.criteria }
      : { ...base, failOpen: s.failOpen }
  }

  /** Whether .env configured a decider at all. */
  available(): boolean {
    return this.base !== null
  }

  /** Validates every field first, then stores them; an unknown key or a bad value changes nothing. */
  update(patch: Record<string, unknown>, now = Date.now()): GateSettings {
    if (!this.base) {
      throw new GateSettingsError(409, 'no decider is configured; set GEMINI_API_KEY or DECISION_API_URL and restart')
    }
    const keys = Object.keys(patch)
    if (keys.length === 0) {
      throw new GateSettingsError(400, 'nothing to change')
    }
    const values: Partial<GateSettings> = {}
    for (const key of keys) {
      if (!KEYS.includes(key as GateSettingKey)) {
        throw new GateSettingsError(400, `unknown setting ${key.slice(0, 40)}`)
      }
      const value = patch[key]
      if (key === 'threshold' || key === 'criteria') {
        if (this.base.kind !== 'gemini') {
          throw new GateSettingsError(409, `${key} applies only to the Gemini gate; the http decider decides by itself`)
        }
        if (key === 'threshold') values.threshold = parseThreshold(value)
        else values.criteria = parseCriteria(value)
      } else {
        values[key as 'enabled' | 'failOpen'] = parseFlag(value, key)
      }
    }
    for (const [key, value] of Object.entries(values)) {
      this.store.setSetting(PREFIX + key, JSON.stringify(value), now)
    }
    return this.settings()
  }

  /** Drops every dashboard override; the .env values apply again. */
  reset(): GateSettings {
    this.store.clearSettings(PREFIX)
    return this.settings()
  }

  describe(): string {
    const overridden = this.overridden()
    const line = this.base && !this.settings().enabled ? 'off (switched off in the dashboard)' : describeGate(this.config())
    return overridden.length ? `${line}; dashboard overrides: ${overridden.join(', ')}` : line
  }

  record(entry: Omit<GateDecisionRecord, 'at' | 'text'> & { text: string }, now = Date.now()): void {
    const reason = entry.reason && entry.reason.length > REASON_MAX ? `${entry.reason.slice(0, REASON_MAX - 1)}…` : entry.reason
    this.history.push({ ...entry, text: snippet(entry.text), reason, at: now })
    if (this.history.length > this.size) {
      this.history.splice(0, this.history.length - this.size)
    }
  }

  /** Newest first. */
  decisions(): GateDecisionRecord[] {
    return this.history.slice().reverse()
  }

  summary() {
    const total = this.history.length
    const count = (outcome: GateOutcome) => this.history.filter((r) => r.outcome === outcome).length
    const pass = count('pass')
    const skip = count('skip')
    const errors = count('fail-open') + count('fail-closed')
    const rate = (n: number) => (total ? n / total : null)
    return {
      total,
      pass,
      skip,
      errors,
      passRate: rate(pass),
      skipRate: rate(skip),
      errorRate: rate(errors),
      avgLatencyMs: total ? Math.round(this.history.reduce((sum, r) => sum + r.latencyMs, 0) / total) : null,
      threshold: this.base?.kind === 'gemini' ? this.settings().threshold : null
    }
  }
}
