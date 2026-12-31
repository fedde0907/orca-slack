import type { BigIntStats } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** The file or folder itself, whatever name, spelling or link leads to it. */
export const fileId = (info: { dev: bigint; ino: bigint }) => `${info.dev}:${info.ino}`

/** What Orca keeps in a bot's home. One of these may be a link to somewhere else. */
const HOME_ENTRIES = ['bot.json', 'SOUL.md', 'MEMORY.md', 'memory', 'AGENTS.md', 'CLAUDE.md']

/** Past this many files, looking for a hard link takes too long and the upload is refused instead. */
const MAX_SCANNED = 100_000

const IN_BOT_HOME = "it belongs to a bot's home folder (its memory and settings), which is never uploaded"
const UNSURE = "it is a hard link, and the bot home folders could not be searched for its other name; upload a copy"

const look = (path: string) => stat(path, { bigint: true }).catch(() => null)

/** `homes` also has a memory folder that is linked from a home. */
type Known = { ids: Set<string>; homes: string[] }

/** Every bot's home below the folders Orca keeps them in, not only the one of the bot that is asking. */
async function knownHomes(botRoots: string[]): Promise<Known> {
  const known: Known = { ids: new Set(), homes: [] }
  const add = async (path: string) => {
    const info = await look(path)
    if (info) {
      known.ids.add(fileId(info))
    }
    return info
  }
  for (const root of botRoots) {
    await add(root)
    for (const name of await readdir(root).catch(() => [])) {
      const home = join(root, name)
      if ((await add(home))?.isDirectory()) {
        const real = await realpath(home).catch(() => home)
        known.homes.push(real)
        for (const path of HOME_ENTRIES.map((entry) => join(real, entry))) {
          const target = (await add(path))?.isDirectory() ? await realpath(path).catch(() => path) : path
          if (target !== path) {
            known.homes.push(target)
          }
        }
      }
    }
  }
  return known
}

/** For a home Orca keeps elsewhere: bot.json beside SOUL.md or MEMORY.md. */
async function looksLikeHome(folder: string): Promise<boolean> {
  const [bot, soul, memory] = await Promise.all(['bot.json', 'SOUL.md', 'MEMORY.md'].map((name) => look(join(folder, name))))
  return Boolean(bot && (soul || memory))
}

async function folderInHome(folder: string, known: Known): Promise<boolean> {
  for (let current = folder; ; current = dirname(current)) {
    const info = await look(current)
    if ((info && known.ids.has(fileId(info))) || (await looksLikeHome(current))) {
      return true
    }
    if (dirname(current) === current) {
      return false
    }
  }
}

/** Looks for another name of the file inside the homes; null when that cannot be told. */
async function hasNameIn(homes: string[], id: string): Promise<boolean | null> {
  const folders = [...homes]
  let seen = 0
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : null))
    seen += entries?.length ?? 0
    if (!entries || seen > MAX_SCANNED) {
      return null
    }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) {
        folders.push(path)
        continue
      }
      const info = await lstat(path, { bigint: true }).catch(() => null)
      if (info && fileId(info) === id) {
        return true
      }
    }
  }
  return false
}

/** Why a file (real path) may not be uploaded when it is in a bot's home, or null. */
export async function botHomeReason(real: string, info: BigIntStats, botRoots: string[]): Promise<string | null> {
  const known = await knownHomes(botRoots)
  return known.ids.has(fileId(info)) || (await folderInHome(dirname(real), known)) ? IN_BOT_HOME : null
}

/** The same for a file elsewhere that is a hard link to one in a home. Slow with large homes, so check this last. */
export async function hardLinkReason(info: BigIntStats, botRoots: string[]): Promise<string | null> {
  if (info.nlink <= 1n) {
    return null
  }
  const found = await hasNameIn((await knownHomes(botRoots)).homes, fileId(info))
  return found === null ? UNSURE : found ? IN_BOT_HOME : null
}

/** True when the folder, links followed, is a bot's home or inside one. */
export async function isInBotHome(folder: string, botRoots: string[]): Promise<boolean> {
  const real = await realpath(folder).catch(() => null)
  return real !== null && folderInHome(real, await knownHomes(botRoots))
}
