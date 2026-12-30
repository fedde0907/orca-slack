import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** A folder only this user can open. Refuses a symlink or a folder someone else made first (as in /tmp). */
export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  const uid = process.getuid?.()
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(`${path} is not a folder owned by this user`)
  }
  if (uid !== undefined && (info.mode & 0o077) !== 0) {
    chmodSync(path, 0o700)
  }
  return path
}

/** Creates the file if needed and keeps it readable by this user only. */
export function privateFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  closeSync(openSync(path, 'a', 0o600))
  chmodSync(path, 0o600)
}

export function dashboardKeyPath(dbPath: string): string {
  return join(dirname(dbPath), 'dashboard-key')
}

/** The key the dashboard API asks for; made once and kept beside the database. */
export function loadDashboardKey(dbPath: string): string {
  const path = dashboardKeyPath(dbPath)
  privateFile(path)
  const saved = readFileSync(path, 'utf8').trim()
  if (/^[A-Za-z0-9_-]{32,}$/.test(saved)) {
    return saved
  }
  const key = randomBytes(24).toString('base64url')
  writeFileSync(path, `${key}\n`, { mode: 0o600 })
  return key
}
