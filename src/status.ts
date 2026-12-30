export type StatusClient = {
  assistant: {
    threads: {
      setStatus: (args: { channel_id: string; thread_ts: string; status: string }) => Promise<unknown>
    }
  }
}

/** Shows text under the composer. Missing scope or an unsupported channel is not worth a log line. */
export async function setThreadStatus(
  client: StatusClient,
  channelId: string,
  threadTs: string,
  status: string
): Promise<boolean> {
  try {
    await client.assistant.threads.setStatus({ channel_id: channelId, thread_ts: threadTs, status })
    return true
  } catch {
    return false
  }
}

export function clearThreadStatus(client: StatusClient, channelId: string, threadTs: string) {
  return setThreadStatus(client, channelId, threadTs, '')
}

export type StatusTimer = {
  arm(channelId: string, threadTs: string): void
  cancel(channelId: string, threadTs: string): void
}

/** Clears a thread's status when the bot never called slack_reply; a new event in the thread restarts the clock. */
export class ThinkingTimeouts implements StatusTimer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly client: StatusClient,
    private readonly timeoutMs: number
  ) {}

  arm(channelId: string, threadTs: string): void {
    this.cancel(channelId, threadTs)
    if (!(this.timeoutMs > 0)) {
      return
    }
    const key = `${channelId}:${threadTs}`
    const timer = setTimeout(() => {
      this.timers.delete(key)
      void clearThreadStatus(this.client, channelId, threadTs)
    }, this.timeoutMs)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  cancel(channelId: string, threadTs: string): void {
    const key = `${channelId}:${threadTs}`
    const timer = this.timers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(key)
    }
  }

  get pending(): number {
    return this.timers.size
  }

  dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
  }
}
