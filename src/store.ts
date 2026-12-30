import { DatabaseSync } from 'node:sqlite'
import { privateFile } from './private-files.js'

export type WhitelistType = 'user' | 'bot' | 'app'

export type WhitelistRow = {
  type: WhitelistType
  id: string
  label: string | null
  added_at: number
}

export type ThreadRow = {
  channel_id: string
  thread_ts: string
  orca_chat_id: string | null
  participating: number
  updated_at: number
}

/** (channel_id, thread_ts) <-> orca_chat_id, plus which threads the bot still follows. */
export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') {
      // SQLite gives the -wal and -shm files the same mode.
      privateFile(path)
    }
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS threads (
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        orca_chat_id TEXT,
        participating INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, thread_ts)
      );
      CREATE INDEX IF NOT EXISTS threads_by_chat ON threads (orca_chat_id);
      CREATE TABLE IF NOT EXISTS seen_events (
        key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS whitelist (
        type TEXT NOT NULL CHECK (type IN ('user', 'bot', 'app')),
        id TEXT NOT NULL,
        label TEXT,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (type, id)
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  getThread(channelId: string, threadTs: string): ThreadRow | undefined {
    return this.db
      .prepare('SELECT * FROM threads WHERE channel_id = ? AND thread_ts = ?')
      .get(channelId, threadTs) as ThreadRow | undefined
  }

  getChatId(channelId: string, threadTs: string): string | null {
    return this.getThread(channelId, threadTs)?.orca_chat_id ?? null
  }

  findThreadByChat(chatId: string): ThreadRow | undefined {
    return this.db
      .prepare('SELECT * FROM threads WHERE orca_chat_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(chatId) as ThreadRow | undefined
  }

  /** Joins the thread; a known chat id is kept unless a new one is given. */
  join(channelId: string, threadTs: string, chatId?: string | null, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO threads (channel_id, thread_ts, orca_chat_id, participating, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (channel_id, thread_ts) DO UPDATE SET
           orca_chat_id = COALESCE(excluded.orca_chat_id, threads.orca_chat_id),
           participating = 1,
           updated_at = excluded.updated_at`
      )
      .run(channelId, threadTs, chatId ?? null, now, now)
  }

  isParticipating(channelId: string, threadTs: string): boolean {
    return this.getThread(channelId, threadTs)?.participating === 1
  }

  /** Stops following the thread until the next @mention; the chat mapping stays for that return. */
  leave(channelId: string, threadTs: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO threads (channel_id, thread_ts, orca_chat_id, participating, created_at, updated_at)
         VALUES (?, ?, NULL, 0, ?, ?)
         ON CONFLICT (channel_id, thread_ts) DO UPDATE SET
           participating = 0,
           updated_at = excluded.updated_at`
      )
      .run(channelId, threadTs, now, now)
  }

  /** True the first time a Slack event key is seen; Socket Mode can redeliver. */
  markSeen(key: string, now = Date.now()): boolean {
    this.db.prepare('DELETE FROM seen_events WHERE seen_at < ?').run(now - 24 * 60 * 60 * 1000)
    const result = this.db
      .prepare('INSERT OR IGNORE INTO seen_events (key, seen_at) VALUES (?, ?)')
      .run(key, now)
    return Number(result.changes) > 0
  }

  participatingThreads(): ThreadRow[] {
    return this.db
      .prepare('SELECT * FROM threads WHERE participating = 1 ORDER BY updated_at DESC')
      .all() as ThreadRow[]
  }

  listWhitelist(): WhitelistRow[] {
    return this.db
      .prepare('SELECT type, id, label, added_at FROM whitelist ORDER BY added_at, type, id')
      .all() as WhitelistRow[]
  }

  whitelistIds(type: WhitelistType): Set<string> {
    const rows = this.db.prepare('SELECT id FROM whitelist WHERE type = ?').all(type) as { id: string }[]
    return new Set(rows.map((row) => row.id))
  }

  /** False when the entry was already there; its label is updated either way. */
  addWhitelist(type: WhitelistType, id: string, label: string | null, now = Date.now()): boolean {
    const exists = this.db.prepare('SELECT 1 FROM whitelist WHERE type = ? AND id = ?').get(type, id)
    this.db
      .prepare(
        `INSERT INTO whitelist (type, id, label, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (type, id) DO UPDATE SET label = excluded.label`
      )
      .run(type, id, label, now)
    return !exists
  }

  removeWhitelist(type: WhitelistType, id: string): boolean {
    const result = this.db.prepare('DELETE FROM whitelist WHERE type = ? AND id = ?').run(type, id)
    return Number(result.changes) > 0
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  }

  setSetting(key: string, value: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, now)
  }

  /** Deletes every setting whose key starts with the prefix; returns how many went. */
  clearSettings(prefix: string): number {
    const result = this.db.prepare("DELETE FROM settings WHERE substr(key, 1, length(?)) = ?").run(prefix, prefix)
    return Number(result.changes)
  }

  close(): void {
    this.db.close()
  }
}
