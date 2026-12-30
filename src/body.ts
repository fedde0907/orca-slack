import { randomBytes } from 'node:crypto'
import { MESSAGES, type Language } from './messages.js'

export type BodyInput = {
  senderName: string | null
  senderId: string
  channelId: string
  channelName: string | null
  channelType: string | undefined
  threadTs: string
  messageTs: string
  text: string
  attachmentPaths: string[]
  failedAttachments: string[]
}

export function threadKey(channelId: string, threadTs: string): string {
  return `Slack ${channelId}:${threadTs}`
}

/** Names from Slack stay on one line, so they cannot add lines of their own to the bot's prompt. */
function oneLine(value: string, max = 200): string {
  return value.replace(/[\s\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').trim().slice(0, max)
}

export function buildSubject(channelId: string, threadTs: string, text: string): string {
  const snippet = oneLine(text, 60)
  return snippet ? `${threadKey(channelId, threadTs)} ${snippet}` : threadKey(channelId, threadTs)
}

/** The bot's instructions come first; the Slack text sits between markers the sender cannot guess. */
export function buildBody(input: BodyInput, language: Language = 'en', marker = randomBytes(8).toString('hex')): string {
  const m = MESSAGES[language].body
  const where =
    input.channelType === 'im'
      ? `DM (${input.channelId})`
      : input.channelName
        ? `#${oneLine(input.channelName)} (${input.channelId})`
        : input.channelId
  const lines = [
    m.intro,
    '',
    ...m.howToReply.map((line) => line.replace('{channel}', input.channelId).replace('{thread}', input.threadTs)),
    '',
    m.safety,
    '',
    `- ${m.from}: ${input.senderName ? oneLine(input.senderName) : m.unknownName} (${input.senderId})`,
    `- ${m.channel}: ${where}`,
    `- ${m.thread}: channel=${input.channelId} thread_ts=${input.threadTs}`,
    `- ${m.messageTs}: ${input.messageTs}`
  ]
  if (input.attachmentPaths.length > 0) {
    lines.push(`- ${m.attachments}:`, ...input.attachmentPaths.map((path) => `  - ${path}`))
  }
  if (input.failedAttachments.length > 0) {
    lines.push(`- ${m.failedAttachments}: ${input.failedAttachments.map((name) => oneLine(name)).join(', ')}`)
  }
  lines.push('', m.message, `--- slack message ${marker} ---`, input.text.trim() || m.noText, `--- end of slack message ${marker} ---`)
  return lines.join('\n')
}
