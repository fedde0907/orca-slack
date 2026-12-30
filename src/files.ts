import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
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

/** Saves each attachment under downloadDir/<channel>/<ts>/, readable by this user only, and returns the paths. */
export async function downloadSlackFiles(
  files: SlackFile[] | undefined,
  options: { token: string; downloadDir: string; channelId: string; ts: string; maxBytes: number; fetch?: Fetch }
): Promise<{ paths: string[]; failed: string[] }> {
  const paths: string[] = []
  const failed: string[] = []
  if (!files?.length) {
    return { paths, failed }
  }
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init))
  const dir = privateDir(
    join(privateDir(join(options.downloadDir, safeFileName(options.channelId, 'channel'))), safeFileName(options.ts, 'message'))
  )
  for (const [index, file] of files.entries()) {
    const label = file.name ?? file.title ?? file.id ?? `file-${index + 1}`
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
      await writeFile(target, await readCapped(res, options.maxBytes), { mode: 0o600, flag: 'wx' })
      paths.push(target)
    } catch {
      failed.push(label)
    }
  }
  return { paths, failed }
}
