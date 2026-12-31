import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isInBotHome } from '../src/bot-homes.js'
import { loadMcpConfig } from '../src/config.js'
import { checkAttachPath, readAttachment } from '../src/file-paths.js'
import { Store } from '../src/store.js'
import { slackAttach, slackDownloadFile } from '../src/tools-files.js'
import { slackReply } from '../src/tools.js'
import { makeContext } from './fake-web.js'
import { fakeSlack } from './fakes.js'

const BOT_HOME = "a bot's home folder"
const OUTSIDE = 'uploads may only come from'
const HOME_KEYS = ['HOME', 'USERPROFILE'] as const
const saved = Object.fromEntries(HOME_KEYS.map((key) => [key, process.env[key]]))
const FILES = ['bot.json', 'SOUL.md', 'MEMORY.md', 'notes.txt', join('memory', 'topic.md'), join('work', 'deep', 'draft.txt')]
/** The user's home folder as the settings spell it, and as it really is. */
let home: string
let real: string

const bots = (...rest: string[]) => join(real, '.orca', 'bots', ...rest)
const state = (...rest: string[]) => join(real, '.orca-slack', ...rest)

function makeBot(folder: string) {
  for (const file of FILES) {
    mkdirSync(join(folder, file, '..'), { recursive: true })
    writeFileSync(join(folder, file), 'private')
  }
}

/** The temp folder is reached through a link, as /var/... on macOS, where /var leads to /private/var. */
beforeEach(() => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-slack-bots-')))
  real = join(base, 'private', 'home')
  mkdirSync(real, { recursive: true })
  symlinkSync(join(base, 'private'), join(base, 'var'), 'junction')
  home = join(base, 'var', 'home')
  for (const key of HOME_KEYS) {
    process.env[key] = home
  }
  expect(homedir()).toBe(home)
  makeBot(bots('alpha'))
  makeBot(bots('beta'))
  for (const folder of [state('exports'), state('attachments'), join(real, 'share')]) {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'ok.txt'), 'hello')
  }
})
afterEach(() => {
  for (const key of HOME_KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = saved[key]
    }
  }
})

function start(env: Record<string, string> = {}) {
  const { files } = loadMcpConfig({ SLACK_BOT_TOKEN: 'a', ...env })
  const { ctx } = makeContext(
    {
      'files.info': { file: { id: 'F1', name: 'a.txt', url_private: 'https://files.slack.com/a' } },
      'files.getUploadURLExternal': { upload_url: 'https://files.slack.com/up', file_id: 'F1' },
      'files.completeUploadExternal': { files: [{ id: 'F1' }] }
    },
    { files, fetch: async () => new Response('hello') }
  )
  const deps = { slack: fakeSlack(), store: new Store(':memory:'), ctx }
  return {
    files,
    attach: (file_path: string) => slackAttach(ctx, { channel: 'C1', file_path }),
    reply: (path: string) => slackReply(deps, { channel: 'C1', thread_ts: '1.0', text: '', file_paths: [path] }),
    download: (out_path?: string) => slackDownloadFile(ctx, 'token', { file_id: 'F1', out_path })
  }
}

describe('ordinary files', () => {
  it('are uploaded from the default folders and the listed ones, under either spelling of a linked folder', async () => {
    for (const listed of [home, real]) {
      const { attach, reply, download } = start({ SLACK_ATTACH_ROOTS: ['~/.orca-slack/exports', join(listed, 'share')].join(delimiter) })
      const downloaded = (await download(`sub-${listed === home}/`)).path
      expect(downloaded).toBe(state('downloads', `sub-${listed === home}`, 'F1-a.txt'))
      expect(statSync(downloaded).ino).toBe(statSync(downloaded.replace(real, home)).ino)
      expect(readFileSync(downloaded, 'utf8')).toBe('hello')
      const paths = [state('exports', 'ok.txt'), state('attachments', 'ok.txt'), join(real, 'share', 'ok.txt'), downloaded]
      for (const path of [...paths, ...paths.map((path) => path.replace(real, home)), '~/.orca-slack/exports/ok.txt']) {
        expect(await attach(path), path).toMatchObject({ size: 5 })
        expect(await reply(path), path).toEqual({ files: 1 })
      }
    }
  })

  it('are refused in the exports folder when SLACK_ATTACH_ROOTS leaves it out, and the refusal does not point there', async () => {
    const { attach, reply } = start({ SLACK_ATTACH_ROOTS: join(home, 'share') })
    for (const folder of [join(real, 'share'), state('attachments')]) {
      expect(await attach(join(folder, 'ok.txt'))).toMatchObject({ size: 5 })
    }
    for (const send of [attach, reply]) {
      const error = await send(state('exports', 'ok.txt')).then(() => 'uploaded', (e: Error) => e.message)
      expect(error).toContain(OUTSIDE)
      expect(error).toContain('Save files meant for Slack in a folder listed in SLACK_ATTACH_ROOTS')
      expect(error).not.toMatch(/exports|\/|\\/)
    }
  })

  it('are uploaded with the whole home folder listed, a second hard link included', async () => {
    const { attach } = start({ SLACK_ATTACH_ROOTS: home })
    linkSync(join(real, 'share', 'ok.txt'), join(real, 'share', 'twin.txt'))
    expect(await attach(join(home, 'share', 'twin.txt'))).toMatchObject({ size: 5 })
  })
})

describe("a bot's home", () => {
  it('is refused with the default folders and with listed ones, and no refusal names a folder of this computer', async () => {
    for (const env of [{}, { SLACK_ATTACH_ROOTS: join(home, 'share') }] as Record<string, string>[]) {
      const { attach, reply } = start(env)
      for (const path of [bots('alpha', 'MEMORY.md'), bots('beta', 'SOUL.md'), `${state('exports')}/../../.orca/bots/alpha/notes.txt`]) {
        await expect(attach(path), path).rejects.toThrow(BOT_HOME)
        const error = await reply(path).catch((e: Error) => e.message)
        expect(error).toContain(BOT_HOME)
        expect(error).not.toContain(real)
        expect(error).not.toContain('.orca/bots')
      }
    }
    const error = await start().attach(join(real, 'share', 'ok.txt')).catch((e: Error) => e.message)
    expect(error).toContain(OUTSIDE)
    expect(error).toContain('Save files meant for Slack in ~/.orca-slack/exports')
    expect(error).not.toContain(real)
  })

  it('stays out when listed itself, by a folder in it or above it, or by a link', async () => {
    symlinkSync(bots('alpha'), join(real, 'share', 'bot'), 'junction')
    symlinkSync(bots(), join(real, 'alias'), 'junction')
    const listed = [bots('alpha'), bots('alpha', 'work'), bots('alpha', 'work', 'deep'), bots(), join(real, '.orca'), join(real, 'share', 'bot'), join(real, 'alias')]
    for (const root of [...listed, ...listed.map((path) => path.replace(real, home))]) {
      const { attach, reply } = start({ SLACK_ATTACH_ROOTS: root })
      const inside = bots('alpha', 'work', 'deep', 'draft.txt')
      await expect(attach(inside), root).rejects.toThrow(BOT_HOME)
      await expect(reply(inside.replace(real, home)), root).rejects.toThrow(BOT_HOME)
    }
    const { attach } = start({ SLACK_ATTACH_ROOTS: [bots(), join(home, 'share')].join(delimiter) })
    for (const file of FILES) {
      await expect(attach(bots('beta', file)), file).rejects.toThrow(BOT_HOME)
      await expect(attach(join(home, 'share', 'bot', file)), file).rejects.toThrow(BOT_HOME)
    }
  })

  it('stays out when the exports, attachment or download folder leads into it', async () => {
    renameSync(state('exports'), state('exports-old'))
    symlinkSync(bots('alpha', 'work'), state('exports'), 'junction')
    const { files, attach } = start({ DOWNLOAD_DIR: bots('alpha', 'memory'), SLACK_DOWNLOAD_DIR: bots('beta', 'work') })
    for (const path of [state('exports', 'deep', 'draft.txt'), bots('alpha', 'memory', 'topic.md'), bots('beta', 'work', 'deep', 'draft.txt')]) {
      await expect(attach(path), path).rejects.toThrow(BOT_HOME)
    }
    for (const folder of [...files.attachRoots, files.downloadDir]) {
      expect(await isInBotHome(folder, files.botRoots), folder).toBe(true)
    }
    expect(await isInBotHome(join(home, 'share'), files.botRoots)).toBe(false)
  })

  it('stays out through a hard link to any file in it', async () => {
    const { attach } = start()
    for (const [i, file] of FILES.entries()) {
      linkSync(bots('beta', file), state('exports', `report-${i}.txt`))
      await expect(attach(state('exports', `report-${i}.txt`)), file).rejects.toThrow(BOT_HOME)
    }
  })

  it('takes in memory that is kept elsewhere and linked from it', async () => {
    mkdirSync(bots('gamma'))
    mkdirSync(join(real, 'share', 'kept'))
    writeFileSync(join(real, 'share', 'kept', 'topic.md'), 'private')
    symlinkSync(join(real, 'share', 'kept'), bots('gamma', 'memory'), 'junction')
    linkSync(join(real, 'share', 'kept', 'topic.md'), join(real, 'share', 'topic.txt'))
    const { attach } = start({ SLACK_ATTACH_ROOTS: join(home, 'share') })
    await expect(attach(join(home, 'share', 'kept', 'topic.md'))).rejects.toThrow(BOT_HOME)
    await expect(attach(join(real, 'share', 'topic.txt'))).rejects.toThrow(BOT_HOME)
  })

  it('is recognised where Orca has another data folder, by the setting or by its files', async () => {
    mkdirSync(join(real, 'data', 'bots', 'delta'), { recursive: true })
    writeFileSync(join(real, 'data', 'bots', 'delta', 'plan.txt'), 'private')
    makeBot(join(real, 'moved', 'epsilon'))
    const { attach } = start({ SLACK_ATTACH_ROOTS: home, ORCA_USER_DATA_PATH: join(home, 'data') })
    await expect(attach(join(home, 'data', 'bots', 'delta', 'plan.txt'))).rejects.toThrow(BOT_HOME)
    await expect(attach(join(home, 'moved', 'epsilon', 'work', 'deep', 'draft.txt'))).rejects.toThrow(BOT_HOME)
  })

  it('stays out when a folder is swapped for a link to it around the check', async () => {
    const { files } = start({ SLACK_ATTACH_ROOTS: join(home, 'share') })
    mkdirSync(join(real, 'share', 'work', 'deep'), { recursive: true })
    const path = join(real, 'share', 'work', 'deep', 'draft.txt')
    writeFileSync(path, 'harmles')
    const swap = () => {
      renameSync(join(real, 'share', 'work'), join(real, 'share', 'aside'))
      symlinkSync(bots('alpha', 'work'), join(real, 'share', 'work'), 'junction')
    }
    const checked = await checkAttachPath(path, files)
    swap()
    await expect(readAttachment(checked, files)).rejects.toThrow('changed while')
    // The check itself saw the bot's file, under the name it had looked up before.
    const { dev, ino, size } = statSync(path, { bigint: true })
    await expect(readAttachment({ path, size: Number(size), id: `${dev}:${ino}` }, files)).rejects.toThrow('changed while')
  })

  it('stays out in another spelling, where the disk ignores case', async ({ skip }) => {
    skip(!existsSync(join(real, '.ORCA', 'BOTS')), 'this disk tells upper and lower case apart')
    for (const root of [bots('alpha').toLowerCase().replace(real.toLowerCase(), real), join(real, '.ORCA', 'Bots', 'ALPHA'), join(real, '.Orca')]) {
      const { attach } = start({ SLACK_ATTACH_ROOTS: root })
      await expect(attach(join(real, '.ORCA', 'bots', 'Alpha', 'WORK', 'Deep', 'draft.TXT')), root).rejects.toThrow(BOT_HOME)
    }
    await expect(start({ SLACK_ATTACH_ROOTS: join(real, '.ORCA', 'Bots', 'ALPHA') }).attach(join(real, '.ORCA', 'Bots', 'ALPHA', 'NOTES.txt'))).rejects.toThrow(BOT_HOME)
    const { attach } = start({ SLACK_ATTACH_ROOTS: state(), CONNECTOR_DB_PATH: state('connector.db') })
    writeFileSync(state('connector.db'), 'private')
    await expect(attach(state('CONNECTOR.DB'))).rejects.toThrow("the connector's own files")
  })
})
