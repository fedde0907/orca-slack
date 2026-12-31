import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readlink, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileId, isBotFile, isInBotHome, isLinkedToBotFile } from './bot-homes.js'
import { expandPath, uploadPlaces } from './config.js'
import type { FileLimits } from './slack-context.js'
import { safeFileName } from './files.js'

/** True when child is root itself or inside it (both already real, absolute paths). */
export function isInside(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep)
}

async function realRoots(roots: string[]): Promise<string[]> {
  const out: string[] = []
  for (const root of roots) {
    const real = await realpath(resolve(root)).catch(() => null)
    if (real) {
      out.push(real)
    }
  }
  return out
}

type Protected = { paths: string[]; ids: Set<string> }

/** SQLite puts these beside the real database file. */
const SQLITE_SUFFIXES = ['', '-wal', '-shm', '-journal']

/** Each name a path has on its way through symlinks, the last one maybe of a file that is not there yet. */
async function namesOf(path: string): Promise<string[]> {
  const out = [path]
  let current = path
  for (let hop = 0; hop < 40; hop++) {
    const parent = await realpath(dirname(current)).catch(() => dirname(current))
    current = join(parent, basename(current))
    out.push(current)
    const target = await readlink(current).catch(() => null)
    if (target === null) {
      break
    }
    current = resolve(parent, target)
  }
  return out
}

/** The connector's own files by name, so one not created yet (a -wal file) is covered, and by identity. */
async function protectedFiles(limits: FileLimits): Promise<Protected> {
  const names = (await Promise.all(limits.protectedFiles.map((path) => namesOf(resolve(path))))).flat()
  const paths = [...new Set(names.flatMap((name) => SQLITE_SUFFIXES.map((suffix) => name + suffix)))]
  const infos = await Promise.all(paths.map((path) => stat(path, { bigint: true }).catch(() => null)))
  return { paths, ids: new Set(infos.flatMap((info) => (info ? [fileId(info)] : []))) }
}

const OWN_FILE = "it is one of the connector's own files (.env, database or dashboard key)"

/** The home folder as given and through symlinks (/home -> /var/home). */
async function homes(): Promise<string[]> {
  const home = homedir()
  return [home, await realpath(home).catch(() => home)]
}

/** The real path of the deepest part of `path` that exists, so symlinks along it are followed. */
async function deepestExisting(path: string): Promise<{ real: string; rest: string[] }> {
  const rest: string[] = []
  let current = path
  for (;;) {
    try {
      return { real: await realpath(current), rest }
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        throw new Error(`Cannot resolve ${path}`)
      }
      rest.unshift(basename(current))
      current = parent
    }
  }
}

const SENSITIVE_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.password-store', '.azure', 'gcloud'])
const SENSITIVE_NAME = /^(\.env(\..+)?|\.envrc|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|p12|pfx|key))$/i

/** App data folders that are not dot-named (macOS ~/Library, Windows ~/AppData) hold tokens too. */
const APP_DATA = ['Library', 'AppData']

/** Secrets and keys never leave the machine through an upload. */
export function sensitiveReason(realPath: string, protectedPaths: string[], homes: string[] = [homedir()]): string | null {
  if (protectedPaths.includes(realPath)) {
    return OWN_FILE
  }
  if (homes.some((home) => APP_DATA.some((name) => isInside(realPath, join(home, name))))) {
    return 'it is inside the app data folder (~/Library or ~/AppData)'
  }
  const parts = realPath.split(sep)
  if (parts.some((part) => SENSITIVE_DIRS.has(part))) {
    return 'it is inside a credentials folder'
  }
  const name = basename(realPath)
  if (name !== '.env.example' && SENSITIVE_NAME.test(name)) {
    return 'it looks like a secret or key file'
  }
  return null
}

/** Inside a root with no dot-named folder or file below it, so ~/.config, ~/.ssh, .git and dotfiles stay out. */
function visibleUnder(real: string, roots: string[]): boolean {
  return roots.some(
    (root) =>
      isInside(real, root) &&
      !relative(root, real)
        .split(sep)
        .some((part) => part.startsWith('.'))
  )
}

const BOT_FILE = "it belongs to a bot's home folder (its memory and settings), which is never uploaded"
const UNSURE_LINK = 'it is a hard link, and the bot home folders could not be searched for its other name'

const CHANGED = 'The file changed while it was being read; try again'

/** Resolves a local file to upload: follows symlinks, must be a regular file inside an attach root, not a secret or part of a bot's home. Errors name the file only: they may end up in Slack. */
export async function checkAttachPath(path: string, limits: FileLimits): Promise<{ path: string; size: number; id: string }> {
  if (!path.trim()) {
    throw new Error('file_path is empty')
  }
  const name = basename(path)
  const real = await realpath(expandPath(path)).catch(() => {
    throw new Error(`No such file: ${name}`)
  })
  const info = await stat(real, { bigint: true }).catch(() => {
    throw new Error(CHANGED)
  })
  if (await isBotFile(real, info, limits.botRoots)) {
    throw new Error(`Refusing ${name}: ${BOT_FILE}`)
  }
  const roots = await realRoots([...limits.attachRoots, limits.downloadDir])
  if (!roots.some((root) => isInside(real, root))) {
    const { save, from } = uploadPlaces(limits)
    throw new Error(`Refusing ${name}: uploads may only come from ${from}. Save files meant for Slack in ${save}`)
  }
  if (!visibleUnder(real, roots)) {
    throw new Error(`Refusing ${name}: hidden files and folders (names starting with ".") are not uploaded`)
  }
  // Before the file is opened: closing the database here would drop SQLite's locks on it.
  const own = await protectedFiles(limits)
  const reason = sensitiveReason(real, own.paths, await homes()) ?? (own.ids.has(fileId(info)) ? OWN_FILE : null)
  if (reason) {
    throw new Error(`Refusing ${name}: ${reason}`)
  }
  const linked = await isLinkedToBotFile(info, limits.botRoots)
  if (linked !== false) {
    throw new Error(`Refusing ${name}: ${linked ? BOT_FILE : `${UNSURE_LINK}; upload a copy`}`)
  }
  if (!info.isFile()) {
    throw new Error(`Not a regular file: ${name}`)
  }
  if (info.size === 0n) {
    throw new Error(`File is empty: ${name}`)
  }
  if (info.size > limits.maxAttachBytes) {
    throw new Error(`File is ${info.size} bytes, over the ${limits.maxAttachBytes}-byte upload limit (SLACK_ATTACH_MAX_BYTES)`)
  }
  return { path: real, size: Number(info.size), id: fileId(info) }
}

const refuseBotHome = (path: string) =>
  new Error(
    `Refusing to write ${basename(path)}: downloads are never saved in a bot's home folder. Use an out_path in another download folder, or set SLACK_DOWNLOAD_DIR or SLACK_DOWNLOAD_ROOTS to a folder outside it`
  )

/**
 * Where a download goes. Relative paths resolve under downloadDir; the real parent (symlinks followed)
 * must be inside a download root and outside every bot's home, where not even a folder is made; an existing file is replaced only with overwrite, never through a symlink.
 */
export async function resolveDownloadPath(
  outPath: string | undefined,
  fileName: string,
  limits: FileLimits,
  overwrite: boolean
): Promise<string> {
  const safeName = safeFileName(fileName, 'file')
  const wanted = outPath?.trim()
  const abs = !wanted ? resolve(limits.downloadDir) : isAbsolute(wanted) ? resolve(wanted) : resolve(limits.downloadDir, wanted)
  const isFolder = async () => !wanted || wanted.endsWith('/') || wanted.endsWith(sep) || Boolean((await stat(abs).catch(() => null))?.isDirectory())
  let target = (await isFolder()) ? join(abs, safeName) : abs
  // Everything about bots' homes is settled before a folder is made. abs may still turn out to be a folder, so ask for a file in it.
  if (await isInBotHome(join(abs, safeName), limits.botRoots)) {
    throw refuseBotHome(target)
  }
  const old = overwrite ? await lstat(target, { bigint: true }).catch(() => null) : null
  const linked = old?.isFile() ? await isLinkedToBotFile(old, limits.botRoots) : false
  if (linked !== false) {
    throw linked ? refuseBotHome(target) : new Error(`Refusing to write ${basename(target)}: ${UNSURE_LINK}; use another out_path`)
  }
  const usable: string[] = []
  for (const root of [limits.downloadDir, ...limits.downloadRoots]) {
    if (!(await isInBotHome(root, limits.botRoots))) {
      usable.push(root)
    }
  }
  if (usable.includes(limits.downloadDir)) {
    await mkdir(limits.downloadDir, { recursive: true, mode: 0o700 })
    // abs may be one of the folders just made.
    target = (await isFolder()) ? join(abs, safeName) : abs
  }
  const roots = await realRoots(usable)
  const parent = dirname(target)
  const { real, rest } = await deepestExisting(parent)
  if (!roots.some((root) => isInside(real, root))) {
    throw new Error(`Refusing to write ${target}: downloads may only go under ${usable.join(', ') || "a download folder outside the bots' homes"} (set SLACK_DOWNLOAD_ROOTS to change)`)
  }
  const wantedPath = join(real, ...rest, basename(target))
  if (!visibleUnder(wantedPath, roots)) {
    throw new Error(`Refusing to write ${wantedPath}: hidden files and folders (names starting with ".") are not download targets`)
  }
  const present = await lstat(wantedPath, { bigint: true }).catch(() => null)
  if (present?.isSymbolicLink()) {
    throw new Error(`Refusing to write ${wantedPath}: it is a symbolic link`)
  }
  if (present && !present.isFile()) {
    throw new Error(`Refusing to write ${wantedPath}: it exists and is not a regular file`)
  }
  if (present && !overwrite) {
    throw new Error(`${wantedPath} already exists; pass overwrite: true or another out_path`)
  }
  const own = await protectedFiles(limits)
  const reason = sensitiveReason(wantedPath, own.paths, await homes()) ?? (present && own.ids.has(fileId(present)) ? OWN_FILE : null)
  if (reason) {
    throw new Error(`Refusing to write ${wantedPath}: ${reason}`)
  }
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const realParent = await realpath(parent)
  if (!roots.some((root) => isInside(realParent, root))) {
    throw new Error(`Refusing to write ${target}: its folder resolves outside the download roots`)
  }
  return join(realParent, basename(target))
}

/** Reads the checked file through one handle. What counts is the file that is open now, not what the name led to before. */
export async function readAttachment(file: { path: string; size: number; id: string }, limits: FileLimits): Promise<Buffer> {
  // Without O_NONBLOCK a named pipe swapped in would block here.
  const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => {
    throw new Error(CHANGED)
  })
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || Number(info.size) !== file.size || fileId(info) !== file.id) {
      throw new Error(CHANGED)
    }
    if ((await protectedFiles(limits)).ids.has(file.id)) {
      throw new Error(`Refusing ${basename(file.path)}: ${OWN_FILE}`)
    }
    // A folder above it may have been swapped for a link around the check; the path must still lead here without one.
    const [real, now] = await Promise.all([realpath(file.path), stat(file.path, { bigint: true })]).catch(() => [null, null] as const)
    if (real !== file.path || !now || fileId(now) !== file.id) {
      throw new Error(CHANGED)
    }
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/**
 * Creates the file exclusively, or replaces it by renaming a fresh temp file over it (never follows a symlink).
 * The path comes from resolveDownloadPath; its folder is looked at again before anything is made, written or renamed.
 */
export async function writeDownload(path: string, data: Uint8Array, overwrite: boolean, limits: FileLimits): Promise<void> {
  const folder = dirname(path)
  const checkFolder = async () => {
    if (await isInBotHome(path, limits.botRoots)) {
      throw refuseBotHome(path)
    }
    if ((await realpath(folder).catch(() => null)) !== folder) {
      throw new Error(`The folder of ${basename(path)} changed during the download; try again`)
    }
  }
  await checkFolder()
  const made = overwrite ? join(folder, `.${basename(path)}.${randomBytes(6).toString('hex')}.part`) : path
  const handle = await open(made, 'wx', 0o600)
  const id = fileId(await handle.stat({ bigint: true }))
  const isOurs = async (name: string) => {
    const info = await lstat(name, { bigint: true }).catch(() => null)
    return info !== null && fileId(info) === id
  }
  const check = async () => {
    await checkFolder()
    if (!(await isOurs(made))) {
      throw new Error(`The folder of ${basename(path)} changed during the download; try again`)
    }
  }
  /** By identity: the name may lead to someone else's file by now, and ours may have moved along with its folder. */
  const discard = async (moved: string | null) => {
    for (const name of [made, moved]) {
      if (name !== null && (await isOurs(name))) {
        await rm(name, { force: true })
      }
    }
  }
  try {
    await check()
    await handle.writeFile(data)
    await check()
  } catch (error) {
    // Only Linux tells where an open file is now.
    await discard(await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null))
    throw error
  } finally {
    await handle.close()
  }
  if (overwrite) {
    try {
      await rename(made, path)
    } catch (error) {
      await discard(null)
      throw error
    }
  }
}
