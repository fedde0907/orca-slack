import { realpath, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isInBotHome } from './bot-homes.js'
import { privateDir } from './private-files.js'
import type { Fetch } from './slack-context.js'
import { fetchWithToken, isSignInPage, readCapped } from './slack-files.js'

export type SlackFile = {
  id?: string
  name?: string
  title?: string
  mimetype?: string
  url_private_download?: string
  url_private?: string
}

export function safeFileName(name: string, fallback: string): string {
  const cleaned = basename(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u0085\u2028\u2029]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return lastBytes(cleaned, 150) || fallback
}

/** File systems limit names in bytes, and a Hangul letter takes three. The end keeps the extension. */
function lastBytes(text: string, max: number): string {
  const chars = [...text]
  let size = Buffer.byteLength(text)
  while (size > max) {
    size -= Buffer.byteLength(chars.shift()!)
  }
  return chars.join('')
}

export type SavedAttachments = {
  paths: string[]
  failed: string[]
  /** The attachment folder leads into a bot's home, so the failed ones were not saved. */
  inBotHome?: boolean
}

/** Saves each attachment under downloadDir/<channel>/<ts>/, readable by this user only, and returns the paths. */
export async function downloadSlackFiles(
  files: SlackFile[] | undefined,
  options: { token: string; downloadDir: string; botRoots: string[]; channelId: string; ts: string; maxBytes: number; fetch?: Fetch }
): Promise<SavedAttachments> {
  const paths: string[] = []
  const failed: string[] = []
  if (!files?.length) {
    return { paths, failed }
  }
  const labels = files.map((file, index) => file.name ?? file.title ?? file.id ?? `file-${index + 1}`)
  const channelDir = join(options.downloadDir, safeFileName(options.channelId, 'channel'))
  const messageDir = join(channelDir, safeFileName(options.ts, 'message'))
  // Not an error: the message itself still goes to the bot.
  if (await isInBotHome(messageDir, options.botRoots)) {
    return { paths, failed: labels, inBotHome: true }
  }
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init))
  privateDir(channelDir)
  const dir = privateDir(messageDir)
  const realDir = await realpath(dir)
  let inBotHome = false
  for (const [index, file] of files.entries()) {
    const label = labels[index]!
    const url = file.url_private_download ?? file.url_private
    if (!url) {
      failed.push(label)
      continue
    }
    try {
      const res = await fetchWithToken(doFetch, url, options.token)
      if (!res.ok || isSignInPage(res, file.mimetype)) {
        throw new Error(`HTTP ${res.status}`)
      }
      const target = join(dir, `${index + 1}-${safeFileName(label, `file-${index + 1}`)}`)
      const data = await readCapped(res, options.maxBytes)
      if (await isInBotHome(dir, options.botRoots)) {
        inBotHome = true
        throw new Error("the folder leads into a bot's home")
      }
      if ((await realpath(dir)) !== realDir) {
        throw new Error('the folder changed')
      }
      await writeFile(target, data, { mode: 0o600, flag: 'wx' })
      paths.push(target)
    } catch {
      failed.push(label)
    }
  }
  return inBotHome ? { paths, failed, inBotHome } : { paths, failed }
}
