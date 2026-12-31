import { linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadMcpConfig } from '../src/config.js'
import { checkAttachPath, readAttachment } from '../src/file-paths.js'
import type { Fetch } from '../src/slack-context.js'
import { slackAttach, slackDownloadFile } from '../src/tools-files.js'
import { makeContext, tempLimits } from './fake-web.js'

const OWN = "the connector's own files"

/** A work folder uploads may come from and downloads may go to, with the connector's files set by the user's settings. */
function setup() {
  const base = tempLimits()
  const work = base.attachRoots[0]!
  const state = join(work, '..', 'state')
  mkdirSync(work, { recursive: true })
  mkdirSync(state)
  const env = { SLACK_BOT_TOKEN: 'a', CONNECTOR_DB_PATH: join(state, 'custom.db'), SLACK_ATTACH_ROOTS: work, SLACK_DOWNLOAD_ROOTS: work }
  const files = { ...loadMcpConfig(env, join(state, 'custom.env')).files, downloadDir: base.downloadDir, botRoots: [] }
  let whileDownloading = () => {}
  const fetch: Fetch = async () => {
    whileDownloading()
    return new Response('new')
  }
  const { ctx, call } = makeContext(
    { 'files.info': { file: { id: 'F1', name: 'a.txt', url_private: 'https://files.slack.com/a' } } },
    { files, fetch }
  )
  return {
    work,
    state,
    files,
    call,
    during: (run: () => void) => (whileDownloading = run),
    upload: (name: string) => slackAttach(ctx, { channel: 'C1', file_path: join(work, name) }),
    overwrite: (name: string) => slackDownloadFile(ctx, 'token', { file_id: 'F1', out_path: join(work, name), overwrite: true })
  }
}

const OWN_FILES = ['custom.env', 'custom.db', 'custom.db-wal', 'custom.db-shm', 'dashboard-key']

describe("the connector's own files under another name", () => {
  it('are neither uploaded nor replaced through a hard link', async () => {
    const { work, state, files, upload, overwrite, call } = setup()
    for (const [i, name] of OWN_FILES.entries()) {
      writeFileSync(join(state, name), 'private')
      linkSync(join(state, name), join(work, `notes-${i}.txt`))
      await expect(upload(`notes-${i}.txt`), name).rejects.toThrow(OWN)
      // Before it is opened: closing the database would drop SQLite's locks on it.
      await expect(checkAttachPath(join(work, `notes-${i}.txt`), files), name).rejects.toThrow(OWN)
      await expect(overwrite(`notes-${i}.txt`), name).rejects.toThrow(OWN)
      expect(readFileSync(join(work, `notes-${i}.txt`), 'utf8')).toBe('private')
    }
    expect(call.calls.filter((c) => c.method.startsWith('files.get'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('are neither uploaded nor replaced when the setting is a symlink to a plain name', async () => {
    const { work, state, upload, overwrite } = setup()
    // custom.db-wal and -shm are left out: SQLite puts them beside the real file.
    for (const [i, name] of ['custom.env', 'custom.db', 'dashboard-key'].entries()) {
      writeFileSync(join(work, `real-${i}`), 'private')
      symlinkSync(join(work, `real-${i}`), join(state, `hop-${i}`))
      symlinkSync(`hop-${i}`, join(state, name))
      await expect(upload(`real-${i}`), name).rejects.toThrow(OWN)
      await expect(overwrite(`real-${i}`), name).rejects.toThrow(OWN)
    }
    writeFileSync(join(work, 'real-1-wal'), 'private')
    await expect(upload('real-1-wal')).rejects.toThrow(OWN)
    await expect(overwrite('real-1-shm')).rejects.toThrow(OWN)
  })

  it.skipIf(process.platform === 'win32')('cannot be created where a dangling symlink points', async () => {
    const { work, state, overwrite } = setup()
    symlinkSync(join(work, 'settings.txt'), join(state, 'custom.env'))
    await expect(overwrite('settings.txt')).rejects.toThrow(OWN)
  })

  it('are not read when they take the place of a checked file', async () => {
    const { work, state, files } = setup()
    writeFileSync(join(state, 'custom.env'), 'private')
    writeFileSync(join(work, 'a.txt'), 'harmles')
    const checked = await checkAttachPath(join(work, 'a.txt'), files)
    linkSync(join(state, 'custom.env'), join(work, 'swap'))
    renameSync(join(work, 'swap'), join(work, 'a.txt'))
    await expect(readAttachment(checked, files)).rejects.toThrow('changed while')
    // Even when the check itself had already seen the swapped file.
    writeFileSync(join(work, 'b.txt'), 'text')
    const early = await checkAttachPath(join(work, 'b.txt'), files)
    linkSync(join(work, 'b.txt'), join(state, 'dashboard-key'))
    await expect(readAttachment(early, files)).rejects.toThrow(OWN)
  })

  it('are not replaced when they take the place of the target during the download', async () => {
    const { work, state, during, overwrite } = setup()
    writeFileSync(join(state, 'custom.db'), 'private')
    writeFileSync(join(work, 'a.txt'), 'old')
    during(() => {
      linkSync(join(state, 'custom.db'), join(work, 'swap'))
      renameSync(join(work, 'swap'), join(work, 'a.txt'))
    })
    await expect(overwrite('a.txt')).rejects.toThrow(OWN)
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('private')
  })

  it('do not get in the way of ordinary files, hard-linked ones included', async () => {
    const { work, files, overwrite } = setup()
    writeFileSync(join(work, 'a.txt'), 'plain')
    linkSync(join(work, 'a.txt'), join(work, 'b.txt'))
    expect(String(await readAttachment(await checkAttachPath(join(work, 'b.txt'), files), files))).toBe('plain')
    expect(readFileSync((await overwrite('b.txt')).path, 'utf8')).toBe('new')
  })
})
