import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readlink, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { botHomeReason, fileId, hardLinkReason } from './bot-homes.js'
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
  const botHome = await botHomeReason(real, info, limits.botRoots)
  if (botHome) {
    throw new Error(`Refusing ${name}: ${botHome}`)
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
  const reason =
    sensitiveReason(real, own.paths, await homes()) ??
    (own.ids.has(fileId(info)) ? OWN_FILE : null) ??
    (await hardLinkReason(info, limits.botRoots))
  if (reason) {
    throw new Error(`Refusing ${name}: ${reason}`)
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

/**
 * Where a download goes. Relative paths resolve under downloadDir; the real parent (symlinks followed)
 * must be inside a download root; an existing file is replaced only with overwrite, never through a symlink.
 */
export async function resolveDownloadPath(
  outPath: string | undefined,
  fileName: string,
  limits: FileLimits,
  overwrite: boolean
): Promise<string> {
  await mkdir(limits.downloadDir, { recursive: true, mode: 0o700 })
  const roots = await realRoots([limits.downloadDir, ...limits.downloadRoots])
  const safeName = safeFileName(fileName, 'file')
  let target: string
  const wanted = outPath?.trim()
  if (!wanted) {
    target = join(limits.downloadDir, safeName)
  } else {
    const abs = isAbsolute(wanted) ? resolve(wanted) : resolve(limits.downloadDir, wanted)
    const existing = await stat(abs).catch(() => null)
    target = wanted.endsWith('/') || wanted.endsWith(sep) || existing?.isDirectory() ? join(abs, safeName) : abs
  }
  const parent = dirname(target)
  const { real, rest } = await deepestExisting(parent)
  if (!roots.some((root) => isInside(real, root))) {
    throw new Error(`Refusing to write ${target}: downloads may only go under ${[limits.downloadDir, ...limits.downloadRoots].join(', ')} (set SLACK_DOWNLOAD_ROOTS to change)`)
  }
  if (!visibleUnder(join(real, ...rest, basename(target)), roots)) {
    throw new Error(`Refusing to write ${target}: hidden files and folders (names starting with ".") are not download targets`)
  }
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const realParent = await realpath(parent)
  if (!roots.some((root) => isInside(realParent, root))) {
    throw new Error(`Refusing to write ${target}: its folder resolves outside the download roots`)
  }
  const finalPath = join(realParent, basename(target))
  const present = await lstat(finalPath, { bigint: true }).catch(() => null)
  if (present?.isSymbolicLink()) {
    throw new Error(`Refusing to write ${finalPath}: it is a symbolic link`)
  }
  if (present && !present.isFile()) {
    throw new Error(`Refusing to write ${finalPath}: it exists and is not a regular file`)
  }
  if (present && !overwrite) {
    throw new Error(`${finalPath} already exists; pass overwrite: true or another out_path`)
  }
  if (!visibleUnder(finalPath, roots)) {
    throw new Error(`Refusing to write ${finalPath}: hidden files and folders (names starting with ".") are not download targets`)
  }
  const own = await protectedFiles(limits)
  const reason = sensitiveReason(finalPath, own.paths, await homes()) ?? (present && own.ids.has(fileId(present)) ? OWN_FILE : null)
  if (reason) {
    throw new Error(`Refusing to write ${finalPath}: ${reason}`)
  }
  return finalPath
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

/** Creates the file exclusively, or replaces it by renaming a fresh temp file over it (never follows a symlink). */
export async function writeDownload(path: string, data: Uint8Array, overwrite: boolean): Promise<void> {
  if (!overwrite) {
    const handle = await open(path, 'wx', 0o600)
    try {
      await handle.writeFile(data)
    } finally {
      await handle.close()
    }
    return
  }
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.part`)
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(data)
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
