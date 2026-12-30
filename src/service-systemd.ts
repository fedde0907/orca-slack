import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

export const UNIT_NAME = 'orca-slack.service'

export function unitPath(home = homedir()): string {
  return join(home, '.config', 'systemd', 'user', UNIT_NAME)
}

export type UnitInput = {
  botName: string
  nodePath: string
  orcaCli: string
  orcaFrom: string
  root: string
  envFile: string
}

function oneLine(name: string, value: string): string {
  if (/[\n\r\0]/.test(value)) {
    throw new Error(`${name} must be a single line`)
  }
  return value
}

/** Specifiers like %h are expanded in every value systemd reads, so a literal % is %%. */
function specifiers(value: string): string {
  return value.replace(/%/g, '%%')
}

/** A double-quoted word: systemd unquotes it and resolves C escapes, so \ and " are escaped. */
function quoted(value: string): string {
  return `"${specifiers(value.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))}"`
}

/** systemd takes the executable path literally and refuses quotes and backslashes in it. */
function execPath(value: string): string {
  if (/["'\\]/.test(value)) {
    throw new Error(`systemd cannot run an executable whose path has quotes or backslashes: ${value}`)
  }
  return quoted(value)
}

/** ExecStart arguments expand $VAR and ${VAR}; $$ is a literal $. */
function execArg(value: string): string {
  return quoted(value).replace(/\$/g, '$$$$')
}

/** Settings read to the end of the line keep inner spaces but lose leading and trailing ones. */
function bare(name: string, value: string): string {
  if (value !== value.trim() || value.endsWith('\\')) {
    throw new Error(`${name} must not start or end with whitespace or end with a backslash`)
  }
  return specifiers(value)
}

export function buildUnit(input: UnitInput): string {
  for (const [name, value] of Object.entries(input)) {
    oneLine(name, value)
  }
  for (const [name, value] of Object.entries({ node: input.nodePath, orca: input.orcaCli, root: input.root })) {
    if (!isAbsolute(value)) {
      throw new Error(`${name} must be an absolute path, got ${value}`)
    }
  }
  const path = [...new Set([dirname(input.nodePath), dirname(input.orcaCli), '/usr/local/bin', '/usr/bin', '/bin'])]
  const env: [string, string][] = [
    ['ORCA_CLI', input.orcaCli],
    ['ORCA_FROM', input.orcaFrom],
    ['CONNECTOR_ENV_FILE', input.envFile],
    ['PATH', path.join(':')]
  ]
  return `[Unit]
Description=${bare('botName', `Orca Slack (${input.botName})`)}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execPath(input.nodePath)} ${execArg(join(input.root, 'dist', 'index.js'))}
WorkingDirectory=${bare('root', input.root)}
Restart=always
RestartSec=10
${env.map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}`).join('\n')}

[Install]
WantedBy=default.target
`
}

export type RunResult = { status: number | null; stdout: string; stderr: string }
export type Run = (command: string, args: string[]) => RunResult

export type SystemdDeps = {
  run: Run
  log: (line: string) => void
  unitFile?: string
}

const systemctl = (deps: SystemdDeps, ...args: string[]) => deps.run('systemctl', ['--user', ...args])

function detail(result: RunResult): string {
  return (result.stderr || result.stdout).trim()
}

/** Writes the unit, reloads systemd and starts it; a running service is restarted to pick up the new unit. */
export function installUnit(deps: SystemdDeps, unit: string): void {
  const file = deps.unitFile ?? unitPath()
  const wasActive = systemctl(deps, 'is-active', '--quiet', UNIT_NAME).status === 0
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, unit, { mode: 0o644 })
  const steps: string[][] = [['daemon-reload'], ['enable', '--now', UNIT_NAME]]
  if (wasActive) {
    steps.push(['restart', UNIT_NAME])
  }
  for (const step of steps) {
    const result = systemctl(deps, ...step)
    if (result.status !== 0) {
      throw new Error(`systemctl --user ${step.join(' ')} failed: ${detail(result)}`)
    }
  }
  deps.log(`[service] installed ${file}`)
  deps.log('[service] to keep it running after logout and start it at boot, run once: sudo loginctl enable-linger "$USER"')
}

export function uninstallUnit(deps: SystemdDeps): void {
  const file = deps.unitFile ?? unitPath()
  systemctl(deps, 'disable', '--now', UNIT_NAME)
  if (existsSync(file)) {
    rmSync(file)
    deps.log(`[service] removed ${file}`)
  } else {
    deps.log('[service] not installed')
  }
  systemctl(deps, 'daemon-reload')
}

export function unitStatus(deps: SystemdDeps): void {
  const file = deps.unitFile ?? unitPath()
  deps.log(`unit: ${existsSync(file) ? file : 'not installed'}`)
  const state = systemctl(deps, 'status', UNIT_NAME, '--no-pager', '--lines=0')
  const summary = state.stdout
    .split('\n')
    .filter((line) => /^\s*(Loaded|Active|Main PID|Tasks|Memory):/.test(line))
    .map((line) => line.trim())
  deps.log(summary.length > 0 ? summary.join('\n') : `systemd: ${detail(state) || 'not loaded'}`)
  const journal = deps.run('journalctl', ['--user', '-u', UNIT_NAME, '-n', '15', '--no-pager'])
  const lines = (journal.stdout || journal.stderr).trimEnd()
  if (lines) {
    deps.log(`\nlast lines of journalctl --user -u ${UNIT_NAME}:\n${lines}`)
  }
}
