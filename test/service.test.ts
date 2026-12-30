import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OrcaClient, type Exec } from '../src/orca.js'
import { parseBotNames, shellWord, toolsAddCommand } from '../src/service-common.js'
import { buildPlist } from '../src/service-plist.js'
import {
  buildUnit,
  installUnit,
  uninstallUnit,
  unitPath,
  unitStatus,
  type Run,
  type RunResult
} from '../src/service-systemd.js'

const BOT = 'Demo Ops Bot'

const plain = {
  botName: BOT,
  nodePath: '/usr/local/bin/node',
  orcaCli: '/usr/bin/orca',
  orcaFrom: 'orca-slack',
  root: '/home/user/.local/share/orca-slack',
  envFile: '/home/user/.local/share/orca-slack/.env'
}

describe('Linux systemd unit', () => {
  it('writes the user unit at ~/.config/systemd/user', () => {
    expect(unitPath('/home/user')).toBe('/home/user/.config/systemd/user/orca-slack.service')
  })

  it('pins absolute paths, restarts forever and starts at login', () => {
    expect(buildUnit(plain)).toBe(`[Unit]
Description=Orca Slack (Demo Ops Bot)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="/usr/local/bin/node" "/home/user/.local/share/orca-slack/dist/index.js"
WorkingDirectory=/home/user/.local/share/orca-slack
Restart=always
RestartSec=10
Environment="ORCA_CLI=/usr/bin/orca"
Environment="ORCA_FROM=orca-slack"
Environment="CONNECTOR_ENV_FILE=/home/user/.local/share/orca-slack/.env"
Environment="PATH=/usr/local/bin:/usr/bin:/bin"

[Install]
WantedBy=default.target
`)
  })

  it('escapes spaces, quotes, %, $ and backslashes for systemd', () => {
    const unit = buildUnit({
      botName: 'Demo 100% "Ops"',
      nodePath: '/opt/my 5% $node/bin/node',
      orcaCli: '/opt/Orca $HOME/orca',
      orcaFrom: 'from\\me',
      root: '/srv/a 50% $v "q" \\b',
      envFile: '/srv/a 50%/conn/my "x".env'
    })
    expect(unit).toContain('Description=Orca Slack (Demo 100%% "Ops")\n')
    expect(unit).toContain('ExecStart="/opt/my 5%% $node/bin/node" "/srv/a 50%% $$v \\"q\\" \\\\b/dist/index.js"\n')
    expect(unit).toContain('WorkingDirectory=/srv/a 50%% $v "q" \\b\n')
    expect(unit).toContain('Environment="ORCA_CLI=/opt/Orca $HOME/orca"\n')
    expect(unit).toContain('Environment="ORCA_FROM=from\\\\me"\n')
    expect(unit).toContain('Environment="CONNECTOR_ENV_FILE=/srv/a 50%%/conn/my \\"x\\".env"\n')
    expect(unit).toContain('Environment="PATH=/opt/my 5%% $node/bin:/opt/Orca $HOME:/usr/local/bin:/usr/bin:/bin"\n')
  })

  it('refuses values that would end a line or are not absolute', () => {
    expect(() => buildUnit({ ...plain, orcaFrom: 'a\nExecStartPre=/bin/false' })).toThrow(/single line/)
    expect(() => buildUnit({ ...plain, nodePath: 'node' })).toThrow(/absolute/)
    expect(() => buildUnit({ ...plain, nodePath: '/opt/"n"/node' })).toThrow(/quotes or backslashes/)
    expect(() => buildUnit({ ...plain, root: '/srv/conn ' })).toThrow(/whitespace/)
    expect(() => buildUnit({ ...plain, root: '/srv/conn\\' })).toThrow(/backslash/)
  })
})

describe('systemctl and journalctl calls', () => {
  let dir: string
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function fake(results: Record<string, Partial<RunResult>> = {}) {
    dir = mkdtempSync(join(tmpdir(), 'orca-slack-unit-'))
    const calls: string[][] = []
    const lines: string[] = []
    const run: Run = (command, args) => {
      calls.push([command, ...args])
      return { status: 0, stdout: '', stderr: '', ...results[[command, ...args].join(' ')] }
    }
    const unitFile = join(dir, 'systemd', 'user', 'orca-slack.service')
    return { deps: { run, log: (line: string) => lines.push(line), unitFile }, calls, lines, unitFile }
  }

  it('install writes the unit, reloads and enables it now', () => {
    const f = fake({ 'systemctl --user is-active --quiet orca-slack.service': { status: 3 } })
    installUnit(f.deps, 'UNIT')
    expect(readFileSync(f.unitFile, 'utf8')).toBe('UNIT')
    expect(f.calls).toEqual([
      ['systemctl', '--user', 'is-active', '--quiet', 'orca-slack.service'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'orca-slack.service']
    ])
    expect(f.lines.join('\n')).toMatch(/loginctl enable-linger/)
  })

  it('install restarts a service that was already running', () => {
    const f = fake()
    installUnit(f.deps, 'UNIT')
    expect(f.calls.at(-1)).toEqual(['systemctl', '--user', 'restart', 'orca-slack.service'])
  })

  it('install stops on a failed systemctl step', () => {
    const f = fake({
      'systemctl --user is-active --quiet orca-slack.service': { status: 3 },
      'systemctl --user daemon-reload': { status: 1, stderr: 'Failed to connect to bus' }
    })
    expect(() => installUnit(f.deps, 'UNIT')).toThrow(/daemon-reload failed: Failed to connect to bus/)
    expect(f.calls).toHaveLength(2)
  })

  it('uninstall disables, removes the unit and reloads', () => {
    const f = fake()
    installUnit(f.deps, 'UNIT')
    f.calls.length = 0
    uninstallUnit(f.deps)
    expect(existsSync(f.unitFile)).toBe(false)
    expect(f.calls).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'orca-slack.service'],
      ['systemctl', '--user', 'daemon-reload']
    ])
  })

  it('status summarizes systemctl status and the last journal lines', () => {
    const f = fake({
      'systemctl --user status orca-slack.service --no-pager --lines=0': {
        status: 0,
        stdout: [
          '● orca-slack.service - Orca Slack (Demo Ops Bot)',
          '     Loaded: loaded (/x; enabled; preset: enabled)',
          '     Active: active (running) since today',
          '   Main PID: 42 (node)',
          '     CGroup: /user.slice/...'
        ].join('\n')
      },
      'journalctl --user -u orca-slack.service -n 15 --no-pager': { stdout: 'connected as orca\n' }
    })
    unitStatus(f.deps)
    expect(f.calls).toEqual([
      ['systemctl', '--user', 'status', 'orca-slack.service', '--no-pager', '--lines=0'],
      ['journalctl', '--user', '-u', 'orca-slack.service', '-n', '15', '--no-pager']
    ])
    const out = f.lines.join('\n')
    expect(out).toContain('Active: active (running) since today')
    expect(out).toContain('Main PID: 42 (node)')
    expect(out).not.toContain('CGroup')
    expect(out).toContain('connected as orca')
  })
})

describe('a bot name with spaces', () => {
  it('matches the whole name in orca bot list --json', () => {
    const list = JSON.stringify({ ok: true, result: { bots: [{ name: 'Demo' }, { name: BOT }] } })
    expect(parseBotNames(list)).toContain(BOT)
    expect(parseBotNames(JSON.stringify({ ok: true, result: { bots: [{ name: 'Demo' }] } }))).not.toContain(BOT)
  })

  it('reaches orca as one --to argument', async () => {
    const calls: string[][] = []
    const exec: Exec = async (_file, args) => {
      calls.push(args)
      return { stdout: JSON.stringify({ ok: true, result: { messageId: 'm', chatId: 'c' } }), stderr: '', code: 0 }
    }
    await new OrcaClient('orca', BOT, exec).sendToBot({ subject: 's', body: 'b', chatId: 'c', threadKey: 'k' })
    expect(calls[0]![calls[0]!.indexOf('--to') + 1]).toBe(`bot:${BOT}`)
    await new OrcaClient('orca', BOT, exec).listChats().catch(() => undefined)
    expect(calls[1]!.slice(0, 4)).toEqual(['bot', 'chats', '--bot', BOT])
  })

  it('is quoted in the MCP registration command', () => {
    expect(toolsAddCommand('/usr/bin/orca-ide', '/usr/bin/node', '/srv/conn', BOT)).toBe(
      "/usr/bin/orca-ide bot tools add '/usr/bin/node /srv/conn/dist/mcp.js' --name slack --bot 'Demo Ops Bot'"
    )
    expect(shellWord("it's")).toBe(`'it'\\''s'`)
  })
})

describe('macOS LaunchAgent', () => {
  it('still builds the plist', () => {
    const plist = buildPlist({
      nodePath: '/opt/homebrew/bin/node',
      orcaCli: '/usr/local/bin/orca',
      orcaFrom: 'orca-slack',
      root: '/Users/me/conn',
      envFile: '/Users/me/conn/.env',
      logFile: '/Users/me/Library/Logs/orca-slack.log'
    })
    expect(plist).toContain('<string>io.github.fedde0907.orca-slack</string>')
    expect(plist).toContain('<string>/Users/me/conn/dist/index.js</string>')
    expect(plist).toContain('<key>KeepAlive</key>\n  <true/>')
    expect(plist).toContain('<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>')
  })
})
