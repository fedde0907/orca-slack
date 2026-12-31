import { basename } from 'node:path'
import { fetchWithToken, isSignInPage, isSlackFileHost, readCapped } from './slack-files.js'
import { checkAttachPath, readAttachment, resolveDownloadPath, writeDownload } from './file-paths.js'
import { safeFileName } from './files.js'
import type { SlackContext } from './slack-context.js'
import { checkTs } from './slack-context.js'

export async function slackDownloadFile(
  ctx: SlackContext,
  token: string,
  args: { file_id: string; out_path?: string; overwrite?: boolean }
) {
  const fileId = args.file_id.trim()
  if (!/^F[A-Z0-9]+$/.test(fileId)) {
    throw new Error(`file_id must look like F0123ABC, got "${args.file_id}"`)
  }
  const info = (await ctx.call('files.info', { file: fileId })).file ?? {}
  const size = typeof info.size === 'number' ? info.size : null
  const max = ctx.files.maxDownloadBytes
  if (size !== null && size > max) {
    throw new Error(`File is ${size} bytes, over the ${max}-byte download limit (SLACK_DOWNLOAD_MAX_BYTES)`)
  }
  const url = info.url_private_download ?? info.url_private
  if (typeof url !== 'string' || !url) {
    throw new Error('Slack gave no download link for this file (external or deleted file?)')
  }
  if (!isSlackFileHost(url)) {
    throw new Error('Refusing to download: the file link is not on a Slack host')
  }
  const name = String(info.name ?? info.title ?? fileId)
  const overwrite = Boolean(args.overwrite)
  const target = await resolveDownloadPath(args.out_path, `${fileId}-${safeFileName(name, 'file')}`, ctx.files, overwrite)
  const res = await fetchWithToken(ctx.fetch, url, token)
  if (!res.ok) {
    throw new Error(`Download failed with HTTP ${res.status}`)
  }
  if (isSignInPage(res, info.mimetype)) {
    throw new Error('Slack returned a sign-in page instead of the file; the bot needs files:read and access to the channel the file was shared in')
  }
  const data = await readCapped(res, max)
  // The download took a while; look again at what is there now.
  if ((await resolveDownloadPath(target, basename(target), ctx.files, overwrite)) !== target) {
    throw new Error(`${target} changed during the download; try again`)
  }
  await writeDownload(target, data, overwrite, ctx.files)
  return { path: target, name, mimetype: info.mimetype ?? null, size: data.byteLength }
}

export type UploadFile = { name: string; title?: string; data: Buffer }

/** Runs the upload checks (roots, hidden files, secrets, size), then reads the file. */
export async function readForUpload(ctx: SlackContext, path: string, filename?: string): Promise<UploadFile> {
  const file = await checkAttachPath(path, ctx.files)
  return {
    name: safeFileName(filename?.trim() || basename(file.path), 'file'),
    data: await readAttachment(file, ctx.files)
  }
}

/** Slack's external upload: a link per file, the bytes without the token, then one share into the channel or thread. */
export async function uploadToSlack(
  ctx: SlackContext,
  args: { channel: string; threadTs?: string; comment?: string; files: UploadFile[] }
): Promise<{ id: string; permalink: string | null }[]> {
  const ids: { id: string; title: string }[] = []
  for (const file of args.files) {
    const slot = await ctx.call('files.getUploadURLExternal', { filename: file.name, length: file.data.byteLength })
    const uploadUrl = String(slot.upload_url ?? '')
    const id = String(slot.file_id ?? '')
    if (!isSlackFileHost(uploadUrl) || !id) {
      throw new Error('Slack returned an unexpected upload link; nothing was uploaded')
    }
    const put = await ctx.fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(file.data),
      redirect: 'error'
    })
    if (!put.ok) {
      throw new Error(`Upload failed with HTTP ${put.status}`)
    }
    ids.push({ id, title: file.title?.trim() || file.name })
  }
  const done = await ctx.call('files.completeUploadExternal', {
    files: JSON.stringify(ids),
    channel_id: args.channel,
    ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
    ...(args.comment?.trim() ? { initial_comment: args.comment } : {})
  })
  const shared = (done.files as { id?: string; permalink?: string }[] | undefined) ?? []
  return ids.map(({ id }, index) => ({ id, permalink: shared[index]?.permalink ?? null }))
}

export async function slackAttach(
  ctx: SlackContext,
  args: { channel: string; file_path: string; thread_ts?: string; text?: string; title?: string; filename?: string }
) {
  const file = await readForUpload(ctx, args.file_path, args.filename)
  const target = await ctx.resolveTarget(args.channel)
  const threadTs = args.thread_ts?.trim() ? checkTs(args.thread_ts, 'thread_ts') : target.threadTs ?? target.ts
  const [uploaded] = await uploadToSlack(ctx, {
    channel: target.channel,
    threadTs,
    comment: args.text,
    files: [{ ...file, title: args.title }]
  })
  return {
    file_id: uploaded!.id,
    channel: target.channel,
    thread_ts: threadTs ?? null,
    filename: file.name,
    size: file.data.byteLength,
    permalink: uploaded!.permalink
  }
}
