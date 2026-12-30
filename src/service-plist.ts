import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

export const SERVICE_LABEL = 'io.github.fedde0907.orca-slack'

export function plistPath(home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
}

export function logPath(home = homedir()): string {
  return join(home, 'Library', 'Logs', 'orca-slack.log')
}

export type PlistInput = {
  nodePath: string
  orcaCli: string
  orcaFrom: string
  root: string
  envFile: string
  logFile: string
}

type PlistValue = string | number | true | string[] | { [key: string]: PlistValue }

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' }
const text = (value: string) => value.replace(/[&<>]/g, (char) => ENTITIES[char]!)

function node(value: PlistValue, pad: string): string {
  if (value === true) return `${pad}<true/>`
  if (typeof value === 'number') return `${pad}<integer>${value}</integer>`
  if (typeof value === 'string') return `${pad}<string>${text(value)}</string>`
  const inner = `${pad}  `
  if (Array.isArray(value)) {
    return [`${pad}<array>`, ...value.map((item) => node(item, inner)), `${pad}</array>`].join('\n')
  }
  const pairs = Object.entries(value).flatMap(([key, item]) => [`${inner}<key>${text(key)}</key>`, node(item, inner)])
  return [`${pad}<dict>`, ...pairs, `${pad}</dict>`].join('\n')
}

/** launchd starts with a bare PATH, so node, orca and their own children are pinned by absolute path. */
export function buildPlist(input: PlistInput): string {
  for (const [name, value] of Object.entries({ node: input.nodePath, orca: input.orcaCli })) {
    if (!isAbsolute(value)) {
      throw new Error(`${name} must be an absolute path, got ${value}`)
    }
  }
  const path = new Set([dirname(input.nodePath), dirname(input.orcaCli), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
  const agent: PlistValue = {
    Label: SERVICE_LABEL,
    ProgramArguments: [input.nodePath, join(input.root, 'dist', 'index.js')],
    WorkingDirectory: input.root,
    EnvironmentVariables: {
      PATH: [...path].join(delimiter),
      ORCA_CLI: input.orcaCli,
      ORCA_FROM: input.orcaFrom,
      CONNECTOR_ENV_FILE: input.envFile
    },
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 10,
    ProcessType: 'Background',
    StandardOutPath: input.logFile,
    StandardErrorPath: input.logFile
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    node(agent, ''),
    '</plist>',
    ''
  ].join('\n')
}

function canRun(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** ORCA_CLI as an absolute path: kept if already absolute, else looked up on PATH. */
export function resolveExecutable(command: string, pathEnv = process.env.PATH ?? ''): string | null {
  const candidates = isAbsolute(command) ? [command] : pathEnv.split(delimiter).filter(Boolean).map((dir) => join(dir, command))
  return candidates.find(canRun) ?? null
}
