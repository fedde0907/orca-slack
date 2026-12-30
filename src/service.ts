#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'dotenv'
import { dashboardUrl, defaultDbPath, defaultOrcaCli, loadOrcaFrom, loadWhitelist, parseDashboardPort, whitelistSize } from './config.js'
import { orcaCliEnv } from './orca.js'
import {
  buildPlist,
  logPath,
  plistPath,
  resolveExecutable,
  SERVICE_LABEL
} from './service-plist.js'
import { loadDashboardKey } from './private-files.js'
import { parseBotNames, toolsAddCommand } from './service-common.js'
import { buildUnit, installUnit, uninstallUnit, unitStatus, UNIT_NAME, type SystemdDeps } from './service-systemd.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const envFile = resolve(process.env.CONNECTOR_ENV_FILE || join(root, '.env'))
const domain = `gui/${process.getuid?.() ?? 0}`
const target = `${domain}/${SERVICE_LABEL}`

function fail(message: string): never {
  console.error(`[service] ${message}`)
  process.exit(1)
}

function launchctl(args: string[]) {
  return spawnSync('launchctl', args, { encoding: 'utf8' })
}

const systemd: SystemdDeps = {
  run: (command, args) => spawnSync(command, args, { encoding: 'utf8' }),
  log: (line) => console.log(line)
}

function readEnv(): Record<string, string> {
  if (!existsSync(envFile)) {
    fail(`${envFile} is missing. Copy .env.example to .env and fill it in.`)
  }
  return parse(readFileSync(envFile))
}

/** Read-only checks against the running Orca: the CLI answers and the bot exists. Nothing is sent. */
function checkOrca(orcaCli: string, botName: string): void {
  const run = (args: string[]) =>
    execFileSync(orcaCli, args, {
      encoding: 'utf8',
      timeout: 30_000,
      env: orcaCliEnv(process.env)
    })
  try {
    console.log(`[service] ${orcaCli} ${run(['--version']).trim()}`)
  } catch (error) {
    fail(`${orcaCli} --version failed: ${(error as Error).message.split('\n')[0]}`)
  }
  let bots: string[]
  try {
    bots = parseBotNames(run(['bot', 'list', '--json']))
  } catch (error) {
    fail(
      `orca bot list failed (is Orca running?): ${(error as Error).message.split('\n')[0]}. ` +
        'Start Orca and run service:install again, or pass --skip-orca-check.'
    )
  }
  if (!bots.includes(botName)) {
    fail(`Orca has no bot named "${botName}"; orca bot list shows ${bots.map((b) => `"${b}"`).join(', ') || 'none'}.`)
  }
  console.log(`[service] bot:${botName} found`)
}

function install(flags: Set<string>): void {
  const env = readEnv()
  for (const key of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'ORCA_BOT_NAME']) {
    if (!env[key]?.trim()) {
      fail(`${key} is not set in ${envFile}.`)
    }
  }
  let orcaFrom: string
  let dashboardPort: number
  try {
    dashboardPort = parseDashboardPort(env.DASHBOARD_PORT)
    orcaFrom = loadOrcaFrom(env)
  } catch (error) {
    fail((error as Error).message)
  }
  if (whitelistSize(loadWhitelist(env)) === 0) {
    console.warn(
      dashboardPort > 0
        ? `[service] the ALLOWED_SLACK_*_IDS lists are empty; once it runs, open the link npm run dashboard prints and add people.`
        : '[service] the ALLOWED_SLACK_*_IDS lists are empty and DASHBOARD_PORT=0; only entries already in the database can reach the bot.'
    )
  }
  const orcaCommand = env.ORCA_CLI?.trim() || defaultOrcaCli()
  const orcaCli = resolveExecutable(orcaCommand)
  if (!orcaCli) {
    fail(`cannot find ${orcaCommand}; install Orca's CLI (Settings > General > Orca CLI) or set ORCA_CLI to its absolute path.`)
  }
  if (!existsSync(join(root, 'dist', 'index.js'))) {
    fail('dist/index.js is missing; run npm run build first.')
  }
  if (root.startsWith(join(homedir(), '.orca', 'bots'))) {
    console.warn(
      `[service] ${root} is inside ~/.orca/bots; Orca owns that folder, install under ~/.local/share/orca-slack instead.`
    )
  }
  if (orcaFrom.startsWith('term_')) {
    console.warn('[service] ORCA_FROM is a terminal handle, which dies with its tab; leave it unset to use orca-slack.')
  }
  if (!flags.has('--print') && !flags.has('--skip-orca-check')) {
    checkOrca(orcaCli, env.ORCA_BOT_NAME!.trim())
  }
  const botName = env.ORCA_BOT_NAME!.trim()
  const linux = process.platform === 'linux'
  let definition: string
  try {
    definition = linux
      ? buildUnit({ botName, nodePath: process.execPath, orcaCli, orcaFrom, root, envFile })
      : buildPlist({ nodePath: process.execPath, orcaCli, orcaFrom, root, envFile, logFile: logPath() })
  } catch (error) {
    fail((error as Error).message)
  }
  if (flags.has('--print')) {
    process.stdout.write(definition)
    return
  }
  if (linux) {
    try {
      installUnit(systemd, definition)
    } catch (error) {
      fail((error as Error).message)
    }
  } else if (process.platform === 'darwin') {
    mkdirSync(dirname(plistPath()), { recursive: true })
    mkdirSync(dirname(logPath()), { recursive: true })
    launchctl(['bootout', target])
    writeFileSync(plistPath(), definition, { mode: 0o644 })
    launchctl(['enable', target])
    const loaded = launchctl(['bootstrap', domain, plistPath()])
    if (loaded.status !== 0) {
      fail(`launchctl bootstrap failed: ${(loaded.stderr || loaded.stdout).trim()}`)
    }
    console.log(`[service] installed ${plistPath()}`)
  } else {
    fail('service:install supports macOS (LaunchAgent) and Linux (systemd --user); --print shows the definition without installing it.')
  }
  console.log(`[service] node ${process.execPath}, orca ${orcaCli}, --from ${orcaFrom}`)
  console.log(`[service] log ${linux ? `journalctl --user -u ${UNIT_NAME}` : logPath()}`)
  console.log(`[service] dashboard ${dashboardPort > 0 ? 'npm run dashboard prints its link' : 'off (DASHBOARD_PORT=0)'}`)
  console.log(`[service] give the bot the Slack tools: ${toolsAddCommand(orcaCli, process.execPath, root, botName)}`)
}

function uninstall(): void {
  if (process.platform === 'linux') {
    uninstallUnit(systemd)
    return
  }
  if (process.platform === 'darwin') {
    launchctl(['bootout', target])
  }
  if (existsSync(plistPath())) {
    rmSync(plistPath())
    console.log(`[service] removed ${plistPath()}`)
  } else {
    console.log('[service] not installed')
  }
}

function dashboardLine(): string {
  if (!existsSync(envFile)) {
    return 'unknown (no .env)'
  }
  try {
    return dashboardUrl(parseDashboardPort(parse(readFileSync(envFile)).DASHBOARD_PORT)) ?? 'off (DASHBOARD_PORT=0)'
  } catch (error) {
    return (error as Error).message
  }
}

function status(): void {
  if (process.platform === 'linux') {
    unitStatus(systemd)
    console.log(`dashboard: ${dashboardLine()}`)
    return
  }
  console.log(`plist: ${existsSync(plistPath()) ? plistPath() : 'not installed'}`)
  console.log(`dashboard: ${dashboardLine()}`)
  if (process.platform === 'darwin') {
    const out = launchctl(['print', target])
    if (out.status !== 0) {
      console.log('launchd: not loaded')
    } else {
      const field = (name: string) => out.stdout.match(new RegExp(`^\\s*${name} = (.+)$`, 'm'))?.[1]
      console.log(`launchd: state ${field('state') ?? '?'}, pid ${field('pid') ?? '-'}, last exit ${field('last exit code') ?? '-'}`)
    }
  }
  if (existsSync(logPath())) {
    const lines = readFileSync(logPath(), 'utf8').trimEnd().split('\n').slice(-15)
    console.log(`\nlast lines of ${logPath()}:\n${lines.join('\n')}`)
  }
}

/** The key travels after #, which browsers never send to a server or a log. */
function dashboardLink(): void {
  const env = readEnv()
  let address: string | null
  try {
    address = dashboardUrl(parseDashboardPort(env.DASHBOARD_PORT))
  } catch (error) {
    fail((error as Error).message)
  }
  if (!address) {
    fail('the dashboard is off (DASHBOARD_PORT=0)')
  }
  console.log(`${address}/#key=${loadDashboardKey(defaultDbPath(env))}`)
}

const [command, ...rest] = process.argv.slice(2)
const flags = new Set(rest)
if (command === 'install') {
  install(flags)
} else if (command === 'uninstall') {
  uninstall()
} else if (command === 'status') {
  status()
} else if (command === 'dashboard') {
  dashboardLink()
} else {
  fail('usage: service.js install [--print] [--skip-orca-check] | uninstall | status | dashboard')
}
