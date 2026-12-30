import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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

/** Protected files as given and through symlinks, so one not created yet (a -wal file) is covered too. */
async function protectedPaths(limits: FileLimits): Promise<string[]> {
  const out: string[] = []
  for (const path of limits.protectedFiles.map((p) => resolve(p))) {
    const parent = await realpath(dirname(path)).catch(() => dirname(path))
    out.push(path, join(parent, basename(path)))
  }
  return out
}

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
export function sensitiveReason(realPath: string, protectedFiles: string[], homes: string[] = [homedir()]): string | null {
  if (protectedFiles.includes(realPath)) {
    return 'it is one of the connector\'s own files (.env, database or dashboard key)'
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

/** Resolves a local file to upload: follows symlinks, must be a regular file inside an attach root, not a secret. */
export async function checkAttachPath(path: string, limits: FileLimits): Promise<{ path: string; size: number }> {
  if (!path.trim()) {
    throw new Error('file_path is empty')
  }
  const real = await realpath(resolve(path)).catch(() => {
    throw new Error(`No such file: ${path}`)
  })
  const roots = await realRoots([...limits.attachRoots, limits.downloadDir])
  if (!roots.some((root) => isInside(real, root))) {
    throw new Error(`Refusing ${path}: uploads may only come from ${limits.attachRoots.join(', ')} (set SLACK_ATTACH_ROOTS to change)`)
  }
  if (!visibleUnder(real, roots)) {
    throw new Error(`Refusing ${path}: hidden files and folders (names starting with ".") are not uploaded`)
  }
  const reason = sensitiveReason(real, await protectedPaths(limits), await homes())
  if (reason) {
    throw new Error(`Refusing ${path}: ${reason}`)
  }
  const info = await stat(real)
  if (!info.isFile()) {
    throw new Error(`Not a regular file: ${path}`)
  }
  if (info.size === 0) {
    throw new Error(`File is empty: ${path}`)
  }
  if (info.size > limits.maxAttachBytes) {
    throw new Error(`File is ${info.size} bytes, over the ${limits.maxAttachBytes}-byte upload limit (SLACK_ATTACH_MAX_BYTES)`)
  }
  return { path: real, size: info.size }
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
  const present = await lstat(finalPath).catch(() => null)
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
  const reason = sensitiveReason(finalPath, await protectedPaths(limits), await homes())
  if (reason) {
    throw new Error(`Refusing to write ${finalPath}: ${reason}`)
  }
  return finalPath
}

/** Reads the checked file through one handle, refusing a symlink swapped in after the check or a changed size. */
export async function readAttachment(path: string, size: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size !== size) {
      throw new Error('The file changed while it was being read; try again')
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
