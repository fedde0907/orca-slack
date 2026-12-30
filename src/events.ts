export type EventResult = 'sent' | 'skipped' | 'ignored' | 'failed'

export type EventEntry = {
  at: number
  channel: string
  threadTs: string
  ts: string
  senderId: string
  postedName: string | null
  source: 'app_mention' | 'message'
  result: EventResult
  reason: string | null
  /** Set when the reply gate judged this event; `reason` then holds its verdict. */
  decided?: boolean
}

export const EVENT_LOG_SIZE = 50

/** The last few handled Slack events, newest last; kept in memory only. */
export class EventLog {
  private readonly entries: EventEntry[] = []

  constructor(
    private readonly size = EVENT_LOG_SIZE,
    private readonly redact: (text: string) => string = (text) => text
  ) {}

  record(entry: Omit<EventEntry, 'at'>, now = Date.now()): void {
    this.entries.push({ ...entry, reason: entry.reason && this.redact(entry.reason), at: now })
    if (this.entries.length > this.size) {
      this.entries.splice(0, this.entries.length - this.size)
    }
  }

  /** The newest event the reply gate judged. */
  lastDecision(): EventEntry | null {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.decided) {
        return this.entries[i]!
      }
    }
    return null
  }

  /** Newest first. */
  recent(limit = this.size): EventEntry[] {
    return this.entries.slice(-Math.max(0, limit)).reverse()
  }
}
