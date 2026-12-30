import type { webApi } from '@slack/bolt'
import type { StatusClient } from './status.js'

/** The Slack calls this project makes, so tests can stand in for WebClient. */
export type SlackApi = StatusClient & {
  postMessage(args: { channel: string; thread_ts: string; text: string }): Promise<{ ts?: string }>
  replies(args: { channel: string; ts: string; limit: number }): Promise<{
    messages?: SlackThreadMessage[]
  }>
  userName(userId: string): Promise<string | null>
  channelName(channelId: string): Promise<string | null>
  /** Workspace members from users.list (needs users:read); only the dashboard asks. */
  listUsers?(): Promise<DirectoryUser[]>
}

export type DirectoryUser = {
  id: string
  name: string
  realName: string | null
  displayName: string | null
  isBot: boolean
  botId: string | null
  appId: string | null
}

type SlackMember = {
  id?: string
  name?: string
  deleted?: boolean
  is_bot?: boolean
  real_name?: string
  profile?: { real_name?: string; display_name?: string; bot_id?: string; api_app_id?: string }
}

export function toDirectoryUser(member: SlackMember): DirectoryUser | null {
  if (!member.id || member.deleted) {
    return null
  }
  const isBot = Boolean(member.is_bot) || member.id === 'USLACKBOT'
  return {
    id: member.id,
    name: member.name ?? member.id,
    realName: member.profile?.real_name || member.real_name || null,
    displayName: member.profile?.display_name || null,
    isBot,
    botId: member.profile?.bot_id || null,
    appId: member.profile?.api_app_id || null
  }
}

export type SlackThreadMessage = {
  ts?: string
  user?: string
  bot_id?: string
  text?: string
  files?: { name?: string; title?: string }[]
}

export function slackApiFrom(client: webApi.WebClient): SlackApi {
  const users = new Map<string, string | null>()
  const channels = new Map<string, string | null>()
  return {
    assistant: {
      threads: { setStatus: (args) => client.assistant.threads.setStatus(args) }
    },
    postMessage: async ({ channel, thread_ts, text }) => {
      const res = await client.chat.postMessage({ channel, thread_ts, text, unfurl_links: false })
      return { ts: res.ts }
    },
    replies: async (args) => {
      // Slack sends the oldest first, so the latest are on the last page.
      const messages: SlackThreadMessage[] = []
      let cursor: string | undefined
      for (let page = 0; page < 5; page++) {
        const res = await client.conversations.replies({ ...args, ...(cursor ? { cursor } : {}) })
        messages.push(...((res.messages ?? []) as SlackThreadMessage[]))
        cursor = res.response_metadata?.next_cursor || undefined
        if (!cursor) {
          break
        }
      }
      return { messages }
    },
    userName: async (userId) => {
      if (!users.has(userId)) {
        const res = await client.users.info({ user: userId }).catch(() => null)
        const profile = res?.user?.profile
        users.set(
          userId,
          profile?.display_name || profile?.real_name || res?.user?.name || null
        )
      }
      return users.get(userId) ?? null
    },
    channelName: async (channelId) => {
      if (!channels.has(channelId)) {
        const res = await client.conversations.info({ channel: channelId }).catch(() => null)
        channels.set(channelId, res?.channel?.name ?? null)
      }
      return channels.get(channelId) ?? null
    },
    listUsers: async () => {
      const found: DirectoryUser[] = []
      let cursor: string | undefined
      for (let page = 0; page < 50; page++) {
        const res = await client.users.list({ limit: 200, ...(cursor ? { cursor } : {}) })
        for (const member of (res.members ?? []) as SlackMember[]) {
          const user = toDirectoryUser(member)
          if (user) {
            found.push(user)
          }
        }
        cursor = res.response_metadata?.next_cursor || undefined
        if (!cursor) {
          break
        }
      }
      return found
    }
  }
}
