import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import type { Whitelist } from './allow.js'
import { MESSAGES, parseLanguage, type Language } from './messages.js'
import { dashboardKeyPath } from './private-files.js'
import type { FileLimits } from './slack-context.js'
import {
  DEFAULT_DECISION_CRITERIA,
  DEFAULT_DECISION_THRESHOLD,
  DEFAULT_DECISION_TIMEOUT_MS,
  DEFAULT_GEMINI_MODEL,
  type DecisionConfig
} from './decision.js'

export type Config = {
  slackBotToken: string
  slackAppToken: string
  allowed: Whitelist
  orcaBotName: string
  orcaCli: string
  orcaFrom: string
  dbPath: string
  downloadDir: string
  /** Folders that hold bot homes; no attachment is saved in them. */
  botRoots: string[]
  language: Language
  thinkingStatus: string
  maxDownloadBytes: number
  thinkingTimeoutMs: number
  decision: DecisionConfig | null
  /** 0 turns the dashboard off. */
  dashboardPort: number
}

/** The fixed `--from` the connector sends as, so it needs no Orca terminal (see README). */
export const DEFAULT_ORCA_FROM = 'orca-slack'
export const DEFAULT_THINKING_TIMEOUT_MS = 180_000
export const DEFAULT_DASHBOARD_PORT = 43180

export function parseDashboardPort(raw: string | undefined): number {
  const text = raw?.trim()
  if (!text) {
    return DEFAULT_DASHBOARD_PORT
  }
  const value = Number(text)
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`DASHBOARD_PORT must be a port number from 1 to 65535, or 0 to turn the dashboard off, got ${text}`)
  }
  return value
}

export function dashboardUrl(port: number): string | null {
  return port > 0 ? `http://127.0.0.1:${port}` : null
}

/**
 * A plain name Orca keeps as the sender's mailbox. Orca reads `orca_session_id:` as a chat (refused
 * unless the CLI runs in it), `peer:` as a paired Orca, and its background-wake names as its own.
 */
export function orcaFromProblem(from: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(from)) {
    return 'use letters, digits, dot, dash or underscore (no spaces or colons), at most 64 characters'
  }
  if (from === 'orca-bg-wake') {
    return 'that name belongs to Orca itself; pick a name of your own'
  }
  return null
}

export function parseTimeoutMs(
  raw: string | undefined,
  fallback: number,
  name = 'THINKING_TIMEOUT_MS'
): number {
  const text = raw?.trim()
  if (!text) {
    return fallback
  }
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a number of milliseconds (0 turns it off), got ${text}`)
  }
  return Math.trunc(value)
}

export function parseAllowedUserIds(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(/[\s,]+/)
      .map((id) => id.trim())
      .filter(Boolean)
  )
}

export function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  const text = raw?.trim().toLowerCase()
  if (!text) {
    return fallback
  }
  if (['true', '1', 'yes', 'on'].includes(text)) {
    return true
  }
  if (['false', '0', 'no', 'off'].includes(text)) {
    return false
  }
  throw new Error(`${name} must be true or false, got ${raw}`)
}

/** DECISION_API_URL wins, then GEMINI_API_KEY; with neither the gate is off. */
export function loadDecisionConfig(env: NodeJS.ProcessEnv = process.env): DecisionConfig | null {
  const url = parseDeciderUrl(env.DECISION_API_URL)
  const apiKey = optionalToken(env, 'GEMINI_API_KEY')
  if (!url && !apiKey) {
    return null
  }
  const common = {
    timeoutMs: parseTimeoutMs(env.DECISION_API_TIMEOUT_MS, DEFAULT_DECISION_TIMEOUT_MS, 'DECISION_API_TIMEOUT_MS'),
    failOpen: parseBoolean(env.DECISION_API_FAIL_OPEN, true, 'DECISION_API_FAIL_OPEN')
  }
  if (url) {
    return { ...common, kind: 'http', url, token: optionalToken(env, 'DECISION_API_TOKEN') }
  }
  return {
    ...common,
    kind: 'gemini',
    apiKey: apiKey!,
    model: env.DECISION_GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
    criteria: env.DECISION_CRITERIA?.trim() || DEFAULT_DECISION_CRITERIA,
    threshold: parseThreshold(env.DECISION_THRESHOLD)
  }
}

/** The thread text and the token go there, so plain http is only for this machine. The message never repeats the URL. */
function parseDeciderUrl(raw: string | undefined): string | null {
  const text = raw?.trim()
  if (!text) {
    return null
  }
  const url = URL.canParse(text) ? new URL(text) : null
  const local = url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (!url || !(url.protocol === 'https:' || local) || url.username || url.password) {
    throw new Error('DECISION_API_URL must be an https:// URL (http:// only for localhost) without a user or password in it')
  }
  return url.href
}

function parseThreshold(raw: string | undefined): number {
  const text = raw?.trim()
  if (!text) {
    return DEFAULT_DECISION_THRESHOLD
  }
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`DECISION_THRESHOLD must be a number from 0 to 1, got ${raw}`)
  }
  return value
}

/** HTTP errors quote a header value they cannot send, so such a token is refused before any request. Never repeats it. */
function headerSafe(value: string, key: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new Error(`${key} holds a line break or another character a token cannot have. Copy it again into .env, on one line.`)
  }
  return value
}

function requiredToken(env: NodeJS.ProcessEnv, key: string): string {
  return headerSafe(required(env, key), key)
}

function optionalToken(env: NodeJS.ProcessEnv, key: string): string | null {
  return headerSafe(env[key]?.trim() ?? '', key) || null
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim()
  if (!value) {
    throw new Error(`${key} is not set. Copy .env.example to .env and fill it in.`)
  }
  return value
}

/** dotenv does not expand `~`, and a relative path would depend on the start folder. */
export function expandPath(path: string): string {
  return resolve(path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path)
}

function pathSetting(raw: string | undefined, ...fallback: string[]): string {
  return raw?.trim() ? expandPath(raw.trim()) : join(homedir(), '.orca-slack', ...fallback)
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return pathSetting(env.CONNECTOR_DB_PATH, 'connector.db')
}

/** Where the connector saves what people attach. */
export function attachmentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return pathSetting(env.DOWNLOAD_DIR, 'attachments')
}

/** Where a bot saves files meant for Slack. Fixed, so the tools can name it without showing a path of this computer. */
export const EXPORTS_LABEL = '~/.orca-slack/exports'

/** What the tools tell a bot: where to save a file for Slack, and where uploads come from. Full paths stay out of it. */
export function uploadPlaces(limits: FileLimits): { save: string; from: string } {
  const received = 'the attachment folder and the default download folder'
  return limits.attachRoots.includes(expandPath(EXPORTS_LABEL))
    ? { save: EXPORTS_LABEL, from: `${EXPORTS_LABEL}, any other folder listed in SLACK_ATTACH_ROOTS, ${received}` }
    : { save: 'a folder listed in SLACK_ATTACH_ROOTS', from: `the folders listed in SLACK_ATTACH_ROOTS, ${received}` }
}

/** The folders Orca keeps bot homes in: the usual one, and the one of an Orca with its own data folder. */
export function botRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const dataDir = env.ORCA_USER_DATA_PATH?.trim()
  return [join(homedir(), '.orca', 'bots'), ...(dataDir ? [join(expandPath(dataDir), 'bots')] : [])]
}

/** On Linux /usr/bin/orca is usually the GNOME screen reader; Orca installs its CLI as orca-ide there. */
export function defaultOrcaCli(platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? 'orca-ide' : 'orca'
}

function parseBytes(raw: string | undefined, fallback: number, name: string): number {
  const text = raw?.trim()
  if (!text) {
    return fallback
  }
  const value = Number(text)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive number of bytes, got ${text}`)
  }
  return value
}

function pathList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(delimiter)
    .map((path) => path.trim())
    .filter(Boolean)
    .map(expandPath)
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024
export const DEFAULT_MAX_ATTACH_BYTES = 100 * 1024 * 1024

/** Where slack_download_file may write and slack_attach / slack_reply may read (see README). */
export function loadFileLimits(env: NodeJS.ProcessEnv, protectedFiles: string[]): FileLimits {
  const listed = pathList(env.SLACK_ATTACH_ROOTS)
  return {
    downloadDir: pathSetting(env.SLACK_DOWNLOAD_DIR, 'downloads'),
    downloadRoots: pathList(env.SLACK_DOWNLOAD_ROOTS),
    attachRoots: [...(listed.length > 0 ? listed : [expandPath(EXPORTS_LABEL)]), attachmentsDir(env)],
    botRoots: botRoots(env),
    protectedFiles: protectedFiles.map((path) => resolve(path)),
    maxDownloadBytes: parseBytes(env.SLACK_DOWNLOAD_MAX_BYTES, DEFAULT_MAX_DOWNLOAD_BYTES, 'SLACK_DOWNLOAD_MAX_BYTES'),
    maxAttachBytes: parseBytes(env.SLACK_ATTACH_MAX_BYTES, DEFAULT_MAX_ATTACH_BYTES, 'SLACK_ATTACH_MAX_BYTES')
  }
}

/** The MCP server needs the bot token, the database and the file limits; SLACK_USER_TOKEN is optional. */
export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env, envFile?: string) {
  const dbPath = defaultDbPath(env)
  return {
    slackBotToken: requiredToken(env, 'SLACK_BOT_TOKEN'),
    slackUserToken: optionalToken(env, 'SLACK_USER_TOKEN'),
    dbPath,
    files: loadFileLimits(env, [dbPath, dashboardKeyPath(dbPath), ...(envFile ? [envFile] : [])])
  }
}

/** The .env lists; the dashboard adds its own entries on top (see allow.ts combinedWhitelist). */
export function loadWhitelist(env: NodeJS.ProcessEnv = process.env): Whitelist {
  return {
    userIds: parseAllowedUserIds(env.ALLOWED_SLACK_USER_IDS),
    botIds: parseAllowedUserIds(env.ALLOWED_SLACK_BOT_IDS),
    appIds: parseAllowedUserIds(env.ALLOWED_SLACK_APP_IDS)
  }
}

export function whitelistSize(list: Whitelist): number {
  return list.userIds.size + list.botIds.size + list.appIds.size
}

/** Null when someone can reach the bot or be added to it; otherwise what is wrong. */
export function whitelistProblem(envList: Whitelist, dbEntries: number, dashboardPort: number): string | null {
  if (whitelistSize(envList) + dbEntries > 0 || dashboardPort > 0) {
    return null
  }
  return 'ALLOWED_SLACK_USER_IDS, ALLOWED_SLACK_BOT_IDS and ALLOWED_SLACK_APP_IDS are all empty, the dashboard list is empty and DASHBOARD_PORT=0, so nobody could reach the bot.'
}

export function loadOrcaFrom(env: NodeJS.ProcessEnv = process.env): string {
  const from = env.ORCA_FROM?.trim() || DEFAULT_ORCA_FROM
  const problem = orcaFromProblem(from)
  if (problem) {
    throw new Error(`ORCA_FROM=${from}: ${problem}.`)
  }
  return from
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const allowed = loadWhitelist(env)
  const language = parseLanguage(env.CONNECTOR_LANG)
  const dashboardPort = parseDashboardPort(env.DASHBOARD_PORT)
  return {
    slackBotToken: requiredToken(env, 'SLACK_BOT_TOKEN'),
    slackAppToken: requiredToken(env, 'SLACK_APP_TOKEN'),
    allowed,
    orcaBotName: required(env, 'ORCA_BOT_NAME'),
    orcaCli: env.ORCA_CLI?.trim() || defaultOrcaCli(),
    orcaFrom: loadOrcaFrom(env),
    dbPath: defaultDbPath(env),
    downloadDir: attachmentsDir(env),
    botRoots: botRoots(env),
    language,
    thinkingStatus: env.THINKING_STATUS?.trim() || MESSAGES[language].thinking,
    maxDownloadBytes: parseBytes(env.SLACK_DOWNLOAD_MAX_BYTES, DEFAULT_MAX_DOWNLOAD_BYTES, 'SLACK_DOWNLOAD_MAX_BYTES'),
    thinkingTimeoutMs: parseTimeoutMs(env.THINKING_TIMEOUT_MS, DEFAULT_THINKING_TIMEOUT_MS),
    decision: loadDecisionConfig(env),
    dashboardPort
  }
}
