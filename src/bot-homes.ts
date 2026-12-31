import type { BigIntStats } from 'node:fs'
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

/** The file or folder itself, whatever name, spelling or link leads to it. */
export const fileId = (info: { dev: bigint; ino: bigint }) => `${info.dev}:${info.ino}`

/** What Orca keeps in a bot's home. One of these may be a link to somewhere else. */
const HOME_ENTRIES = ['bot.json', 'SOUL.md', 'MEMORY.md', 'memory', 'AGENTS.md', 'CLAUDE.md']

/** Past this many files, looking for a hard link takes too long and the file is refused instead. */
const MAX_SCANNED = 100_000

const look = (path: string) => stat(path, { bigint: true }).catch(() => null)

/** The part of a path that exists, links followed, and the names below it that do not exist yet. */
type Place = { real: string; missing: string[] }

/** Follows links that lead to nothing yet too, since something may be made there. */
async function placeOf(path: string): Promise<Place> {
  const missing: string[] = []
  let current = resolve(path)
  for (let hops = 0; ; ) {
    const real = await realpath(current).catch(() => null)
    if (real !== null || dirname(current) === current) {
      return { real: real ?? current, missing }
    }
    const target = hops < 40 ? await readlink(current).catch(() => null) : null
    if (target !== null) {
      hops++
      // The folder of a link counts from where that folder really is.
      current = resolve(await realpath(dirname(current)).catch(() => dirname(current)), target)
    } else {
      missing.unshift(basename(current))
      current = dirname(current)
    }
  }
}

/** `homes` also has a memory folder that is linked from a home; `unmade` what belongs to one but is not there yet. */
type Known = { ids: Set<string>; homes: string[]; unmade: { id: string; missing: string[] }[] }

/** Every bot's home below the folders Orca keeps them in, not only the one of the bot that is asking. */
async function knownHomes(botRoots: string[]): Promise<Known> {
  const known: Known = { ids: new Set(), homes: [], unmade: [] }
  const add = async (path: string) => {
    const info = await look(path)
    if (info) {
      known.ids.add(fileId(info))
    } else {
      const { real, missing } = await placeOf(path)
      const parent = await look(real)
      if (parent && missing.length > 0) {
        known.unmade.push({ id: fileId(parent), missing })
      }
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

/** True when an existing file (real path) is in a bot's home, or is one of its files kept elsewhere. */
export async function isBotFile(real: string, info: BigIntStats, botRoots: string[]): Promise<boolean> {
  const known = await knownHomes(botRoots)
  return known.ids.has(fileId(info)) || (await folderInHome(dirname(real), known))
}

/** True when a file elsewhere is a hard link to one in a home, null when that cannot be told. Slow with large homes, so check this last. */
export async function isLinkedToBotFile(info: BigIntStats, botRoots: string[]): Promise<boolean | null> {
  return info.nlink > 1n ? hasNameIn((await knownHomes(botRoots)).homes, fileId(info)) : false
}

/** True when the file or folder, links followed, is a bot's home or in one. It need not exist yet. */
export async function isInBotHome(path: string, botRoots: string[]): Promise<boolean> {
  const [{ real, missing }, known] = await Promise.all([placeOf(path), knownHomes(botRoots)])
  if (await folderInHome(real, known)) {
    return true
  }
  const info = await look(real)
  const same = (a: string, b: string | undefined) => a.toLowerCase() === b?.toLowerCase()
  return known.unmade.some((place) => info !== null && place.id === fileId(info) && place.missing.every((name, i) => same(name, missing[i])))
}
