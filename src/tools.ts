import type { SlackApi } from './slack-api.js'
import type { SlackContext } from './slack-context.js'
import { clearThreadStatus } from './status.js'
import type { Store } from './store.js'
import { readForUpload, uploadToSlack } from './tools-files.js'

export type ToolDeps = { slack: SlackApi; store: Store }

/** A plain message (or files) in the thread, then the "Thinking..." status is cleared. */
export async function slackReply(
  deps: ToolDeps & { ctx: SlackContext },
  args: { channel: string; thread_ts: string; text: string; file_paths?: string[] }
): Promise<{ ts?: string; files?: number }> {
  const paths = args.file_paths ?? []
  if (!args.text.trim() && paths.length === 0) {
    throw new Error('Give text or file_paths.')
  }
  const files = []
  for (const path of paths) {
    files.push(await readForUpload(deps.ctx, path))
  }
  try {
    if (files.length > 0) {
      await uploadToSlack(deps.ctx, { channel: args.channel, threadTs: args.thread_ts, comment: args.text, files })
      return { files: files.length }
    }
    const sent = await deps.slack.postMessage({
      channel: args.channel,
      thread_ts: args.thread_ts,
      text: args.text
    })
    return { ts: sent.ts }
  } finally {
    await clearThreadStatus(deps.slack, args.channel, args.thread_ts)
  }
}

/** Stops relaying the thread's follow-ups until someone @mentions the bot there again. */
export async function slackLeaveThread(
  deps: ToolDeps,
  args: { channel: string; thread_ts: string }
): Promise<{ left: true }> {
  deps.store.leave(args.channel, args.thread_ts)
  await clearThreadStatus(deps.slack, args.channel, args.thread_ts)
  return { left: true }
}
