import { mentionsUser, senderVerdict, type SelfIdentity, type Whitelist } from './allow.js'
import { buildBody } from './body.js'
import { askDecision, recentThreadMessages, type DecisionConfig, type FetchLike } from './decision.js'
import type { EventLog, EventResult } from './events.js'
import { outcomeOf, type ReplyGate } from './gate.js'
import type { SavedAttachments, SlackFile } from './files.js'
import { MESSAGES, type Language } from './messages.js'
import { OrcaCliError, type SendToBot, type SendReceipt } from './orca.js'
import type { SlackApi } from './slack-api.js'
import { clearThreadStatus, setThreadStatus, type StatusTimer } from './status.js'
import type { Store } from './store.js'

export type SlackMessageEvent = {
  type?: string
  subtype?: string
  channel: string
  channel_type?: string
  user?: string
  bot_id?: string
  app_id?: string
  username?: string
  bot_profile?: { name?: string }
  text?: string
  ts: string
  thread_ts?: string
  files?: SlackFile[]
}

export type HandlerDeps = {
  store: Store
  slack: SlackApi
  orca: { sendToBot(request: SendToBot): Promise<SendReceipt> }
  downloadFiles: (
    files: SlackFile[] | undefined,
    where: { channelId: string; ts: string }
  ) => Promise<SavedAttachments>
  allowed: Whitelist
  self: SelfIdentity
  /** Language of the bot's instructions and of the failure notice in Slack. */
  language?: Language
  thinkingStatus: string
  statusTimer: StatusTimer
  log?: (message: string, error?: unknown) => void
  /**
   * Asked only for follow-ups in a followed channel thread; null or absent lets everything through.
   * With `gate`, its live settings win over `config` and each verdict lands in its history.
   */
  decision?: { config?: DecisionConfig | null; gate?: ReplyGate; botName: string; fetch?: FetchLike; now?: () => number }
  /** The dashboard's recent-event list. */
  events?: EventLog
}

export type Source = 'app_mention' | 'message'

type Route = { threadTs: string; rejoin: boolean; gated: boolean }

/** Which thread an event belongs to, or why the connector stays out; `quiet` reasons are routine noise. */
export function routeWithReason(
  deps: Pick<HandlerDeps, 'store' | 'allowed' | 'self'>,
  event: SlackMessageEvent,
  source: Source
): { route: Route } | { route: null; reason: string; quiet: boolean } {
  const verdict = senderVerdict(event, deps.allowed, deps.self)
  if (verdict === 'own') {
    return { route: null, reason: 'own message', quiet: true }
  }
  if (verdict === 'subtype') {
    return { route: null, reason: `subtype ${event.subtype}`, quiet: true }
  }
  if (verdict === 'not_whitelisted') {
    // Plain channel chatter from others is noise; a mention, a DM or a followed thread is someone trying to reach the bot.
    // A channel mention also arrives as a message event; only the app_mention one counts.
    const channelMention = event.channel_type !== 'im' && mentionsUser(event.text, deps.self.userId)
    const reaching =
      source === 'app_mention' ||
      (!channelMention &&
        (event.channel_type === 'im' ||
          Boolean(event.thread_ts && deps.store.isParticipating(event.channel, event.thread_ts))))
    return { route: null, reason: 'sender not on the allowlist', quiet: !reaching }
  }
  const threadTs = event.thread_ts ?? event.ts
  if (source === 'app_mention') {
    return { route: { threadTs, rejoin: true, gated: false } }
  }
  if (event.channel_type === 'im') {
    // A left DM thread stays quiet until a mention (DMs send no app_mention); a new top-level DM is a new thread.
    if (event.thread_ts && !mentionsUser(event.text, deps.self.userId) && deps.store.getThread(event.channel, event.thread_ts)?.participating === 0) {
      return { route: null, reason: 'left this DM thread', quiet: false }
    }
    return { route: { threadTs, rejoin: false, gated: false } }
  }
  // The app_mention event carries mentions in channels; handling both would send twice.
  if (!event.thread_ts || mentionsUser(event.text, deps.self.userId)) {
    return { route: null, reason: 'handled as app_mention or not in a thread', quiet: true }
  }
  return deps.store.isParticipating(event.channel, event.thread_ts)
    ? { route: { threadTs, rejoin: false, gated: true } }
    : { route: null, reason: 'thread not followed', quiet: true }
}

/** Which thread an event belongs to, or null when the connector should stay out of it. */
export function routeEvent(
  deps: Pick<HandlerDeps, 'store' | 'allowed' | 'self'>,
  event: SlackMessageEvent,
  source: Source
): Route | null {
  return routeWithReason(deps, event, source).route
}

/** One send at a time per thread, so a quick follow-up doesn't open a second chat. */
const lastInThread = new Map<string, Promise<void>>()
async function inThreadOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  const before = lastInThread.get(key)
  let release = () => {}
  const mine = new Promise<void>((resolve) => {
    release = resolve
  })
  lastInThread.set(key, mine)
  try {
    await before
    return await run()
  } finally {
    release()
    if (lastInThread.get(key) === mine) {
      lastInThread.delete(key)
    }
  }
}

/** Whether the decider wants the bot to answer; decided before any status shows. */
async function shouldReply(
  deps: HandlerDeps,
  event: SlackMessageEvent,
  threadTs: string,
  senderId: string,
  postedName: string | null
): Promise<{ reply: boolean; reason: string | null; decided: boolean }> {
  const decision = deps.decision
  const config = decision?.gate ? decision.gate.config() : (decision?.config ?? null)
  if (!decision || !config) {
    return { reply: true, reason: null, decided: false }
  }
  const clock = decision.now ?? Date.now
  const [senderName, channelName, recentMessages] = await Promise.all([
    event.user ? deps.slack.userName(event.user).catch(() => null) : Promise.resolve(null),
    deps.slack.channelName(event.channel).catch(() => null),
    recentThreadMessages(deps.slack, event.channel, threadTs)
  ])
  const name = senderName ?? postedName
  const started = clock()
  const result = await askDecision(
    config,
    {
      botName: decision.botName,
      botUserId: deps.self.userId ?? null,
      channelId: event.channel,
      ...(channelName ? { channelName } : {}),
      threadTs,
      messageTs: event.ts,
      senderId,
      ...(name ? { senderName: name } : {}),
      isBot: Boolean(event.bot_id) || event.subtype === 'bot_message',
      text: event.text ?? '',
      recentMessages
    },
    decision.fetch
  )
  const latencyMs = Math.max(0, Math.round(clock() - started))
  decision.gate?.record({
    channel: event.channel,
    channelName: channelName ?? null,
    threadTs,
    ts: event.ts,
    senderId,
    senderName: name ?? null,
    text: event.text ?? '',
    p: result.error ? null : (result.probability ?? null),
    threshold: config.kind === 'gemini' ? config.threshold : null,
    latencyMs,
    outcome: outcomeOf(result, config.failOpen),
    reason: result.error ?? result.reason ?? null
  })
  const where = `${event.channel}:${event.ts}`
  if (result.error) {
    deps.log?.(
      `decision failed for ${where} (${result.error}), ${result.shouldReply ? 'passing it on' : 'skipping it'}`
    )
  } else {
    deps.log?.(`decision ${result.shouldReply ? 'passed' : 'skipped'} ${where}${result.reason ? `: ${result.reason}` : ''}`)
  }
  const reason = result.error
    ? `decision failed (${result.error}), fail-${config.failOpen ? 'open' : 'closed'}`
    : (result.reason ?? null)
  return { reply: result.shouldReply, reason, decided: true }
}

export async function handleSlackEvent(
  deps: HandlerDeps,
  event: SlackMessageEvent,
  source: Source
): Promise<'ignored' | 'skipped' | 'duplicate' | 'sent' | 'failed'> {
  // A bot_message has no user; it is named by its bot or app and the name it posted under.
  const senderId = event.user ?? event.bot_id ?? event.app_id ?? 'unknown'
  const postedName = event.username ?? event.bot_profile?.name ?? null
  let decided = false
  const record = (result: EventResult, threadTs: string, reason: string | null) =>
    deps.events?.record({
      ...(decided ? { decided: true } : {}),
      channel: event.channel,
      threadTs,
      ts: event.ts,
      senderId,
      postedName,
      source,
      result,
      reason
    })
  const routed = routeWithReason(deps, event, source)
  if (!routed.route) {
    // Socket Mode can redeliver; a separate key keeps a later real delivery unaffected.
    if (!routed.quiet && deps.events && deps.store.markSeen(`ignored:${event.channel}:${event.ts}`)) {
      record('ignored', event.thread_ts ?? event.ts, routed.reason)
    }
    return 'ignored'
  }
  if (!deps.store.markSeen(`${event.channel}:${event.ts}`)) {
    return 'duplicate'
  }
  const { route } = routed
  const { threadTs } = route
  if (!route.gated) {
    // Followed from now on: a reply can arrive before Orca has taken this message.
    deps.store.join(event.channel, threadTs)
  }
  let gateReason: string | null = null
  if (route.gated) {
    const verdict = await shouldReply(deps, event, threadTs, senderId, postedName)
    gateReason = verdict.reason
    decided = verdict.decided
    if (!verdict.reply) {
      record('skipped', threadTs, gateReason)
      return 'skipped'
    }
  }
  await setThreadStatus(deps.slack, event.channel, threadTs, deps.thinkingStatus)
  deps.statusTimer.arm(event.channel, threadTs)
  return inThreadOrder(`${event.channel}:${threadTs}`, async () => {
    try {
      const [senderName, channelName, files] = await Promise.all([
        event.user
          ? deps.slack.userName(event.user).catch(() => null)
          : Promise.resolve(null),
        event.channel_type === 'im'
          ? Promise.resolve(null)
          : deps.slack.channelName(event.channel).catch(() => null),
        deps.downloadFiles(event.files, { channelId: event.channel, ts: event.ts })
      ])
      if (files.inBotHome) {
        deps.log?.(`attachments of ${event.channel}:${event.ts} were not saved: DOWNLOAD_DIR leads into a bot's home folder; set it to a folder outside`)
      }
      const text = event.text ?? ''
      const body = buildBody({
        senderName: senderName ?? postedName,
        senderId,
        channelId: event.channel,
        channelName,
        channelType: event.channel_type,
        threadTs,
        messageTs: event.ts,
        text,
        attachmentPaths: files.paths,
        failedAttachments: files.failed,
        attachmentsInBotHome: files.inBotHome
      }, deps.language)
      const known = deps.store.getChatId(event.channel, threadTs)
      let receipt: SendReceipt
      try {
        receipt = await deps.orca.sendToBot({ body, chatId: known })
      } catch (error) {
        // A chat Orca closed takes no mail; the thread continues in a new one.
        if (!known || !(error instanceof OrcaCliError)) {
          throw error
        }
        deps.log?.(`chat ${known} refused the message, starting a new chat`, error)
        receipt = await deps.orca.sendToBot({ body, chatId: null })
      }
      if (!receipt.chatId) {
        deps.log?.(`sent ${receipt.messageId} but could not tell which chat it opened`)
      }
      deps.store.join(event.channel, threadTs, receipt.chatId)
      record('sent', threadTs, gateReason)
      return 'sent'
    } catch (error) {
      deps.log?.('could not pass the Slack message to Orca', error)
      deps.statusTimer.cancel(event.channel, threadTs)
      await clearThreadStatus(deps.slack, event.channel, threadTs)
      const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
      await deps.slack
        .postMessage({
          channel: event.channel,
          thread_ts: threadTs,
          // The error can name local paths, so only the log and the dashboard get it.
          text: MESSAGES[deps.language ?? 'en'].relayFailed
        })
        .catch(() => undefined)
      record('failed', threadTs, reason)
      return 'failed'
    }
  })
}
