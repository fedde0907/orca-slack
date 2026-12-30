export type IncomingSender = {
  user?: string
  bot_id?: string
  app_id?: string
  subtype?: string
}

/** Who may reach the bot: people and bot users (U...), bots (B...), apps (A...). */
export type Whitelist = {
  userIds: ReadonlySet<string>
  botIds: ReadonlySet<string>
  appIds: ReadonlySet<string>
}

/** The connector's own Slack identity from auth.test (and bots.info for the app). */
export type SelfIdentity = {
  userId: string | undefined
  botId: string | undefined
  appId?: string | undefined
}

/** .env lists plus the dashboard's SQLite entries, read on every check so changes apply without a restart. */
export function combinedWhitelist(
  fixed: Whitelist,
  db: { whitelistIds(type: 'user' | 'bot' | 'app'): Set<string> }
): Whitelist {
  const union = (a: ReadonlySet<string>, b: Set<string>) => {
    for (const id of a) {
      b.add(id)
    }
    return b
  }
  return {
    get userIds() {
      return union(fixed.userIds, db.whitelistIds('user'))
    },
    get botIds() {
      return union(fixed.botIds, db.whitelistIds('bot'))
    },
    get appIds() {
      return union(fixed.appIds, db.whitelistIds('app'))
    }
  }
}

export function isSelfId(id: string, self: SelfIdentity): boolean {
  return id === self.userId || id === self.botId || id === self.appId
}

const HANDLED_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast', 'bot_message'])

/** The bot's own posts never come back in, whatever the whitelist says, or it would answer itself forever. */
export function isOwnMessage(event: IncomingSender, self: SelfIdentity): boolean {
  return Boolean(
    (self.userId && event.user === self.userId) ||
      (self.botId && event.bot_id === self.botId) ||
      (self.appId && event.app_id === self.appId)
  )
}

/** Only whitelisted people, bots and apps; never the bot itself, edits or deletions. */
export function isAllowedSender(
  event: IncomingSender,
  allowed: Whitelist,
  self: SelfIdentity
): boolean {
  return senderVerdict(event, allowed, self) === 'allowed'
}

export type SenderVerdict = 'allowed' | 'own' | 'subtype' | 'not_whitelisted'

export function senderVerdict(event: IncomingSender, allowed: Whitelist, self: SelfIdentity): SenderVerdict {
  if (isOwnMessage(event, self)) {
    return 'own'
  }
  if (!HANDLED_SUBTYPES.has(event.subtype)) {
    return 'subtype'
  }
  const listed = Boolean(
    (event.user && allowed.userIds.has(event.user)) ||
      (event.bot_id && allowed.botIds.has(event.bot_id)) ||
      (event.app_id && allowed.appIds.has(event.app_id))
  )
  return listed ? 'allowed' : 'not_whitelisted'
}

export function mentionsUser(text: string | undefined, userId: string | undefined): boolean {
  return Boolean(text && userId && text.includes(`<@${userId}>`))
}
