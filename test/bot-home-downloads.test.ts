import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildBody } from '../src/body.js'
import { isInBotHome } from '../src/bot-homes.js'
import { attachmentsDir, botRoots, loadMcpConfig } from '../src/config.js'
import { resolveDownloadPath, writeDownload } from '../src/file-paths.js'
import { downloadSlackFiles } from '../src/files.js'
import { slackAttach, slackDownloadFile } from '../src/tools-files.js'
import { makeContext } from './fake-web.js'

const BOT_HOME = "never saved in a bot's home folder"
const HOME_KEYS = ['HOME', 'USERPROFILE'] as const
const saved = Object.fromEntries(HOME_KEYS.map((key) => [key, process.env[key]]))
/** The user's home folder as the settings spell it, and as it really is. */
let home: string
let real: string

const bots = (...rest: string[]) => join(real, '.orca', 'bots', ...rest)
const asSpelled = (path: string) => path.replace(real, home)

/** The temp folder is reached through a link, as /var/... on macOS, where /var leads to /private/var. */
beforeEach(() => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-slack-downloads-')))
  real = join(base, 'private', 'home')
  mkdirSync(join(real, 'share'), { recursive: true })
  symlinkSync(join(base, 'private'), join(base, 'var'), 'junction')
  home = join(base, 'var', 'home')
  for (const key of HOME_KEYS) {
    process.env[key] = home
  }
  expect(homedir()).toBe(home)
  for (const bot of ['alpha', 'beta']) {
    mkdirSync(bots(bot, 'memory'), { recursive: true })
    for (const file of ['bot.json', 'SOUL.md', 'MEMORY.md', join('memory', 'topic.md')]) {
      writeFileSync(bots(bot, file), 'kept')
    }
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

/** Everything below the user's home: names, identity, permissions and content. */
function tree(folder = real): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name)
    const info = lstatSync(path)
    const what = info.isSymbolicLink() ? readlinkSync(path) : info.isFile() ? readFileSync(path, 'utf8') : ''
    return [`${path} ${info.ino} ${info.mode} ${what}`, ...(info.isDirectory() ? tree(path) : [])]
  })
}

function start(env: Record<string, string> = {}, whileFetching = () => {}) {
  const { files } = loadMcpConfig({ SLACK_BOT_TOKEN: 'a', ...env })
  const fetched: string[] = []
  const { ctx } = makeContext(
    {
      'files.info': { file: { id: 'F1', name: 'a.txt', url_private: 'https://files.slack.com/a' } },
      'files.getUploadURLExternal': { upload_url: 'https://files.slack.com/up', file_id: 'F1' },
      'files.completeUploadExternal': { files: [{ id: 'F1' }] }
    },
    {
      files,
      fetch: async (url) => {
        fetched.push(url)
        whileFetching()
        return new Response('hello')
      }
    }
  )
  return {
    files,
    fetched,
    attach: (file_path: string) => slackAttach(ctx, { channel: 'C1', file_path }),
    download: (out_path?: string, overwrite = false) => slackDownloadFile(ctx, 'token', { file_id: 'F1', out_path, overwrite })
  }
}

/** Refused before the file is fetched, with nothing made or changed and no folder of this computer named. */
async function expectRefused(run: ReturnType<typeof start>, out?: string, why = BOT_HOME) {
  const before = tree()
  for (const overwrite of [false, true]) {
    const error = await run.download(out, overwrite).then(({ path }) => `saved ${path}`, (e: Error) => e.message)
    expect(error, out).toContain(why)
    expect(error, out).not.toContain(real)
    expect(error, out).not.toContain(home)
  }
  expect(run.fetched).toEqual([])
  expect(tree()).toEqual(before)
}

describe("slack_download_file and a bot's home", () => {
  it('saves nothing in one, however the download folder is set', async () => {
    symlinkSync(bots('beta'), join(real, 'share', 'bot'), 'junction')
    const folders = [bots('alpha'), bots('alpha', 'memory'), bots('alpha', 'new', 'deep', 'er'), bots(), bots('gamma', 'files'), join(real, 'share', 'bot'), join(real, 'share', 'bot', 'new', 'deep')]
    for (const folder of [...folders, ...folders.map(asSpelled)]) {
      await expectRefused(start({ SLACK_DOWNLOAD_DIR: folder }))
      await expectRefused(start({ SLACK_DOWNLOAD_DIR: folder }), 'sub/x/')
      await expectRefused(start({ SLACK_DOWNLOAD_ROOTS: folder }), `${folder}/b.txt`)
    }
    for (const above of [join(real, '.orca'), home]) {
      const run = start({ SLACK_DOWNLOAD_ROOTS: above })
      for (const out of ['MEMORY.md', 'b.txt', 'memory/topic.md', 'new/deep/b.txt', '../beta/bot.json', '../b.txt']) {
        await expectRefused(run, `${bots('alpha')}/${out}`)
      }
    }
    await expectRefused(start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share') }), join(home, 'share', 'bot', 'b.txt'))
  })

  it('saves nothing where a bot keeps its memory elsewhere, there already or not', async () => {
    mkdirSync(bots('gamma'))
    mkdirSync(join(real, 'share', 'kept'))
    writeFileSync(join(real, 'share', 'soul.md'), 'kept')
    symlinkSync(join(real, 'share', 'kept'), bots('gamma', 'memory'), 'junction')
    const run = start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share') })
    await expectRefused(run, join(home, 'share', 'kept', 'new', 'b.txt'))
    if (process.platform !== 'win32') {
      symlinkSync(join(real, 'share', 'soul.md'), bots('gamma', 'SOUL.md'))
      symlinkSync(join(real, 'share', 'later', 'MEMORY.md'), bots('gamma', 'MEMORY.md'))
      symlinkSync(bots('alpha', 'later'), join(real, 'share', 'dangling'))
      for (const out of ['soul.md', 'later/MEMORY.md', 'dangling/b.txt']) {
        await expectRefused(run, join(home, 'share', out))
      }
      expect((await run.download(join(home, 'share', 'later', 'b.txt'))).path).toBe(join(real, 'share', 'later', 'b.txt'))
    }
  })

  it('knows a home by its files, by the data folder of Orca, and before there is any bot', async () => {
    mkdirSync(join(real, 'share', 'moved'))
    writeFileSync(join(real, 'share', 'moved', 'bot.json'), 'kept')
    writeFileSync(join(real, 'share', 'moved', 'SOUL.md'), 'kept')
    await expectRefused(start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share') }), join(home, 'share', 'moved', 'new', 'b.txt'))
    const data = join(home, 'share', 'data')
    const run = start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share'), ORCA_USER_DATA_PATH: data })
    await expectRefused(run, join(data, 'bots', 'delta', 'b.txt'))
    expect((await run.download(join(data, 'other', 'b.txt'))).path).toBe(join(real, 'share', 'data', 'other', 'b.txt'))
  })

  it('does not replace a file that is also in a home under another name', async () => {
    linkSync(bots('beta', 'memory', 'topic.md'), join(real, 'share', 'topic.txt'))
    const run = start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share') })
    const before = tree()
    await expect(run.download(join(home, 'share', 'topic.txt'), true)).rejects.toThrow(BOT_HOME)
    expect(run.fetched).toEqual([])
    expect(tree()).toEqual(before)
  })

  it('saves nothing in one that takes the place of the folder meanwhile, and leaves no temporary file', async () => {
    const work = join(real, 'share', 'work')
    const swap = () => {
      renameSync(work, `${work}-aside`)
      symlinkSync(bots('alpha'), work, 'junction')
    }
    const undo = () => {
      renameSync(work, `${work}-link-${readdirSync(join(real, 'share')).length}`)
      renameSync(`${work}-aside`, work)
    }
    mkdirSync(work)
    writeFileSync(join(work, 'MEMORY.md'), 'mine')
    const names = () => tree().filter((line) => !line.startsWith(join(real, 'share', 'work-')) && !line.startsWith(join(real, '.orca-slack')))
    for (const overwrite of [false, true]) {
      const out = join(work, overwrite ? 'MEMORY.md' : 'new.txt')
      const before = names()
      const run = start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share') }, swap)
      await expect(run.download(out, overwrite)).rejects.toThrow(BOT_HOME)
      expect(readdirSync(`${work}-aside`)).toEqual(['MEMORY.md'])
      undo()
      expect(names()).toEqual(before)

      // After the last look at the path, before anything is made.
      const { files } = start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share') })
      const path = await resolveDownloadPath(out, 'x', files, overwrite)
      swap()
      // Not even made and removed again.
      const touched = () => lstatSync(bots('alpha'), { bigint: true }).mtimeNs
      const last = touched()
      await expect(writeDownload(path, Buffer.from('new'), overwrite, files)).rejects.toThrow(BOT_HOME)
      expect(touched()).toBe(last)
      expect(readdirSync(`${work}-aside`)).toEqual(['MEMORY.md'])
      undo()
      expect(names()).toEqual(before)

      // While the file is being written.
      async function* data() {
        yield Buffer.from('new')
        swap()
      }
      await expect(writeDownload(path, data() as unknown as Uint8Array, overwrite, files)).rejects.toThrow(BOT_HOME)
      if (process.platform === 'linux') {
        expect(readdirSync(`${work}-aside`)).toEqual(['MEMORY.md'])
      }
      undo()
      if (process.platform === 'linux') {
        expect(names()).toEqual(before)
      }
      expect(readFileSync(bots('alpha', 'MEMORY.md'), 'utf8')).toBe('kept')
    }
  })

  it('stays out in another spelling, where the disk ignores case', async ({ skip }) => {
    skip(!existsSync(join(real, '.ORCA', 'BOTS')), 'this disk tells upper and lower case apart')
    for (const folder of [join(real, '.ORCA', 'Bots', 'ALPHA'), join(real, '.Orca', 'BOTS', 'Alpha', 'New', 'Deep'), join(home, '.ORCA', 'bots', 'Gamma')]) {
      await expectRefused(start({ SLACK_DOWNLOAD_DIR: folder }))
      await expectRefused(start({ SLACK_DOWNLOAD_ROOTS: folder }), join(folder, 'More', 'b.txt'))
    }
    const data = join(home, 'share', 'Data')
    await expectRefused(start({ SLACK_DOWNLOAD_ROOTS: join(home, 'share'), ORCA_USER_DATA_PATH: data }), join(home, 'share', 'dATA', 'BOTS', 'x', 'b.txt'))
  })
})

describe('other downloads', () => {
  it('are saved as before in the same folders, replaced on request, and can be sent on', async () => {
    const run = start({ SLACK_DOWNLOAD_ROOTS: [bots('alpha'), join(home, 'share')].join(delimiter), SLACK_ATTACH_ROOTS: join(home, 'share') })
    const first = (await run.download()).path
    expect(first).toBe(join(real, '.orca-slack', 'downloads', 'F1-a.txt'))
    expect((await run.download('.', true)).path).toBe(first)
    const other = (await run.download(join(home, 'share', 'new', 'deep', 'b.txt'))).path
    expect(other).toBe(join(real, 'share', 'new', 'deep', 'b.txt'))
    await expect(run.download(other)).rejects.toThrow('already exists')
    writeFileSync(other, 'old')
    linkSync(other, join(real, 'share', 'twin.txt'))
    expect((await run.download(other, true)).path).toBe(other)
    expect(readFileSync(other, 'utf8')).toBe('hello')
    expect(readFileSync(join(real, 'share', 'twin.txt'), 'utf8')).toBe('old')
    for (const path of [first, other, asSpelled(first), asSpelled(other)]) {
      expect(await run.attach(path)).toMatchObject({ size: 5 })
    }
    await expect(run.download(join(real, 'elsewhere', 'b.txt'))).rejects.toThrow('downloads may only go under')
    expect(readdirSync(join(real, 'share', 'new', 'deep'))).toEqual(['b.txt'])
  })

  it('go into a folder above the default one in another spelling too, where the disk ignores case', async ({ skip }) => {
    skip(!existsSync(join(real, 'SHARE')), 'this disk tells upper and lower case apart')
    const run = start({ SLACK_DOWNLOAD_DIR: join(home, 'dl', 'default'), SLACK_DOWNLOAD_ROOTS: home })
    expect((await run.download(join(home, 'DL'))).path.toLowerCase()).toBe(join(real, 'dl', 'F1-a.txt').toLowerCase())
    expect((await run.download()).path).toBe(join(real, 'dl', 'default', 'F1-a.txt'))
  })

  it('may use a listed folder that is made along with the default one, but no other that is not there', async () => {
    const run = start({ SLACK_DOWNLOAD_DIR: join(home, 'dl', 'default'), SLACK_DOWNLOAD_ROOTS: [join(home, 'dl'), join(home, 'missing')].join(delimiter) })
    expect((await run.download(join(home, 'dl', 'b.txt'))).path).toBe(join(real, 'dl', 'b.txt'))
    await expect(run.download(join(home, 'missing', 'b.txt'))).rejects.toThrow('downloads may only go under')
    expect(existsSync(join(real, 'missing'))).toBe(false)
  })

  it.each([
    ['one level up', 'home/dl', 'dl'],
    ['two levels up', 'home', ''],
    ['one level up, really spelled', 'private/home/dl', 'dl'],
    ['one level up, through a linked folder', 'home/link/dl', 'dl'],
    ['one level up, through a link to what is not there yet', 'home/ahead', 'dl'],
    ['the default folder through such a link', 'home/ahead/default', 'dl/default']
  ])('go into a folder above the default one before that is made: %s', async (_, spelled, folder) => {
    symlinkSync(real, join(real, 'link'), 'junction')
    symlinkSync(join(real, 'dl'), join(real, 'ahead'), 'junction')
    const run = start({ SLACK_DOWNLOAD_DIR: join(home, 'dl', 'default'), SLACK_DOWNLOAD_ROOTS: home })
    const outPath = spelled.startsWith('private') ? join(real, '..', '..', spelled) : join(home, '..', spelled)
    expect((await run.download(outPath)).path).toBe(join(real, folder, 'F1-a.txt'))
    expect((await run.download(undefined, true)).path).toBe(join(real, 'dl', 'default', 'F1-a.txt'))
  })

  it('work in a listed folder when the default one is in a home, where nothing is made', async () => {
    const run = start({ SLACK_DOWNLOAD_DIR: bots('alpha', 'files'), SLACK_DOWNLOAD_ROOTS: join(home, 'share') })
    expect((await run.download(join(home, 'share', 'b.txt'))).path).toBe(join(real, 'share', 'b.txt'))
    const error = await run.download(join(home, 'elsewhere', 'b.txt')).catch((e: Error) => e.message)
    expect(error).toContain('downloads may only go under')
    expect(error).not.toContain('.orca')
    expect(existsSync(bots('alpha', 'files'))).toBe(false)
  })
})

describe('attachments people send', () => {
  const save = (folder: string, fetched: string[] = [], whileFetching = () => {}) =>
    downloadSlackFiles([{ name: 'a.txt', url_private: 'https://files.slack.com/a' }, { name: 'b.txt', url_private: 'https://files.slack.com/b' }], {
      token: 'token',
      downloadDir: attachmentsDir({ DOWNLOAD_DIR: folder }),
      botRoots: botRoots({}),
      channelId: 'C1',
      ts: '1.0',
      maxBytes: 10,
      fetch: async (url) => {
        fetched.push(url)
        whileFetching()
        return new Response('hello')
      }
    })

  it("are not saved in a bot's home, without an error, and the bot is told why", async () => {
    for (const folder of [bots('alpha'), bots('alpha', 'new', 'deep'), asSpelled(bots('beta', 'memory')), bots()]) {
      const before = tree()
      const fetched: string[] = []
      const result = await save(folder, fetched)
      expect(result).toEqual({ paths: [], failed: ['a.txt', 'b.txt'], inBotHome: true })
      expect(fetched).toEqual([])
      expect(tree()).toEqual(before)
      expect(await isInBotHome(folder, botRoots({}))).toBe(true)
      const input = { senderName: null, senderId: 'U1', channelId: 'C1', channelName: null, channelType: 'channel', threadTs: '1.0', messageTs: '1.0', text: 'hi', attachmentPaths: [], failedAttachments: result.failed }
      expect(buildBody({ ...input, attachmentsInBotHome: result.inBotHome })).toContain("- Attachments not downloaded: a.txt, b.txt\n  - The connector's DOWNLOAD_DIR leads into a bot's home folder")
      expect(buildBody(input)).not.toContain('DOWNLOAD_DIR')
    }
  })

  it('are saved elsewhere as before, but not in a home that takes the place of the folder meanwhile', async () => {
    const folder = join(home, 'share', 'in')
    expect(await save(folder)).toEqual({ paths: ['1-a.txt', '2-b.txt'].map((name) => join(folder, 'C1', '1.0', name)), failed: [] })
    const next = join(real, 'share', 'next')
    const before = tree(bots())
    let swapped = false
    const result = await save(next, [], () => {
      if (!swapped) {
        swapped = true
        renameSync(join(next, 'C1', '1.0'), join(next, 'aside'))
        symlinkSync(bots('alpha'), join(next, 'C1', '1.0'), 'junction')
      }
    })
    expect(result).toEqual({ paths: [], failed: ['a.txt', 'b.txt'], inBotHome: true })
    expect(tree(bots())).toEqual(before)
    expect(readdirSync(join(next, 'aside'))).toEqual([])
  })
})
