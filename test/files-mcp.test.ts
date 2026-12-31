import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Fetch } from '../src/slack-context.js'
import { Store } from '../src/store.js'
import { sensitiveReason } from '../src/file-paths.js'
import { isSlackFileHost } from '../src/slack-files.js'
import { slackAttach, slackDownloadFile } from '../src/tools-files.js'
import { slackReply } from '../src/tools.js'
import { makeContext, tempLimits } from './fake-web.js'
import { fakeSlack } from './fakes.js'

const TOKEN = 'xoxb-test-not-a-real-token'
const FILE_URL = 'https://files.slack.com/files-pri/T1-F1/download/report.txt'

type Seen = { url: string; init?: RequestInit }

function fileFetch(body: string, seen: Seen[], extra: Record<string, string> = {}): Fetch {
  return async (url, init) => {
    seen.push({ url, init })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/plain', ...extra } })
  }
}

function infoHandler(file: Record<string, unknown> = {}) {
  return { 'files.info': { file: { id: 'F1', name: 'report.txt', mimetype: 'text/plain', size: 5, url_private_download: FILE_URL, ...file } } }
}

describe('slack_download_file', () => {
  it('saves under the download folder with the token sent only to Slack', async () => {
    const seen: Seen[] = []
    const files = tempLimits()
    const { ctx } = makeContext(infoHandler(), { files, fetch: fileFetch('hello', seen) })
    const res = await slackDownloadFile(ctx, TOKEN, { file_id: 'F1' })
    expect(res.path).toBe(join(realpathSync.native(files.downloadDir), 'F1-report.txt'))
    expect(res).toMatchObject({ name: 'report.txt', size: 5 })
    expect(readFileSync(res.path, 'utf8')).toBe('hello')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(FILE_URL)
    expect((seen[0]!.init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen[0]!.init!.redirect).toBe('manual')
    expect(JSON.stringify(res)).not.toContain(TOKEN)
  })

  it('refuses links and redirects off Slack without sending the token', async () => {
    const seen: Seen[] = []
    for (const url of ['https://evil.example.com/f', 'http://files.slack.com/f', 'https://files.slack.com.evil.io/f', 'https://u:p@files.slack.com/f']) {
      const { ctx } = makeContext(infoHandler({ url_private_download: url }), { fetch: fileFetch('x', seen) })
      await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1' })).rejects.toThrow('not on a Slack host')
    }
    expect(seen).toEqual([])

    const redirecting: Fetch = async (url, init) => {
      seen.push({ url, init })
      return new Response(null, { status: 302, headers: { location: 'https://attacker.example.net/steal' } })
    }
    const { ctx } = makeContext(infoHandler(), { fetch: redirecting })
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1' })).rejects.toThrow('non-Slack host')
    expect(seen.map((s) => s.url)).toEqual([FILE_URL])
    expect(isSlackFileHost('https://files.slack.com/x')).toBe(true)
    expect(isSlackFileHost('https://files.slack.com:8443/x')).toBe(false)
  })

  it('enforces the size limit from files.info and from the body', async () => {
    const seen: Seen[] = []
    const files = tempLimits({ maxDownloadBytes: 4 })
    const big = makeContext(infoHandler({ size: 5 }), { files, fetch: fileFetch('hello', seen) })
    await expect(slackDownloadFile(big.ctx, TOKEN, { file_id: 'F1' })).rejects.toThrow('download limit')
    expect(seen).toEqual([])
    const lying = makeContext(infoHandler({ size: 1 }), { files, fetch: fileFetch('hello', seen) })
    await expect(slackDownloadFile(lying.ctx, TOKEN, { file_id: 'F1' })).rejects.toThrow('download limit')
    expect(existsSync(join(files.downloadDir, 'F1-report.txt'))).toBe(false)
  })

  it('keeps out_path inside the download roots, through .. and symlinks', async () => {
    const files = tempLimits()
    const outside = join(dirname(files.downloadDir), 'outside')
    mkdirSync(outside, { recursive: true })
    mkdirSync(files.downloadDir, { recursive: true })
    symlinkSync(outside, join(files.downloadDir, 'escape'))
    const { ctx } = makeContext(infoHandler(), { files, fetch: fileFetch('hello', []) })
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: '../outside/x.txt' })).rejects.toThrow('downloads may only go under')
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: join(outside, 'x.txt') })).rejects.toThrow('downloads may only go under')
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'escape/x.txt' })).rejects.toThrow('downloads may only go under')
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'escape/new/x.txt' })).rejects.toThrow('downloads may only go under')
    expect(existsSync(join(outside, 'x.txt'))).toBe(false)
    expect(existsSync(join(outside, 'new'))).toBe(false)

    const nested = await slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'sub/dir/' })
    expect(nested.path).toBe(join(realpathSync.native(files.downloadDir), 'sub', 'dir', 'F1-report.txt'))
    const extra = await slackDownloadFile(
      makeContext(infoHandler(), { files: { ...files, downloadRoots: [outside] }, fetch: fileFetch('hello', []) }).ctx,
      TOKEN,
      { file_id: 'F1', out_path: join(outside, 'ok.txt') }
    )
    expect(readFileSync(extra.path, 'utf8')).toBe('hello')
  })

  it('does not overwrite without overwrite: true, and never writes through a symlink', async () => {
    const files = tempLimits()
    const { ctx } = makeContext(infoHandler(), { files, fetch: fileFetch('new', []) })
    mkdirSync(files.downloadDir, { recursive: true })
    const existing = join(files.downloadDir, 'keep.txt')
    writeFileSync(existing, 'old')
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'keep.txt' })).rejects.toThrow('already exists')
    expect(readFileSync(existing, 'utf8')).toBe('old')
    await slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'keep.txt', overwrite: true })
    expect(readFileSync(existing, 'utf8')).toBe('new')

    const victim = join(dirname(files.downloadDir), 'victim.txt')
    writeFileSync(victim, 'secret')
    symlinkSync(victim, join(files.downloadDir, 'link.txt'))
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'link.txt', overwrite: true })).rejects.toThrow('symbolic link')
    expect(readFileSync(victim, 'utf8')).toBe('secret')
  })

  it('never writes to hidden paths or the protected files, even with overwrite', async () => {
    const files = tempLimits()
    mkdirSync(files.downloadDir, { recursive: true })
    const db = join(files.downloadDir, 'connector.db')
    writeFileSync(db, 'db')
    const { ctx } = makeContext(infoHandler(), { files: { ...files, protectedFiles: [db] }, fetch: fileFetch('evil', []) })
    for (const out of ['.bashrc', '.git/hooks/pre-commit', 'repo/.git/config', '.ssh/authorized_keys']) {
      await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: out, overwrite: true })).rejects.toThrow('hidden files')
    }
    expect(existsSync(join(files.downloadDir, '.git'))).toBe(false)
    expect(existsSync(join(files.downloadDir, 'repo'))).toBe(false)
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'connector.db', overwrite: true })).rejects.toThrow('own files')
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1', out_path: 'deploy.pem' })).rejects.toThrow('secret or key')
    expect(readFileSync(db, 'utf8')).toBe('db')
  })

  it('reports a sign-in page instead of saving it, and checks the file id', async () => {
    const seen: Seen[] = []
    const { ctx } = makeContext(infoHandler(), { fetch: fileFetch('<html>', seen, { 'content-type': 'text/html' }) })
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: 'F1' })).rejects.toThrow('sign-in page')
    await expect(slackDownloadFile(ctx, TOKEN, { file_id: '../etc' })).rejects.toThrow('file_id')
  })
})

describe('slack_attach', () => {
  function setup(fetch?: Fetch) {
    const files = tempLimits()
    const work = files.attachRoots[0]!
    mkdirSync(work, { recursive: true })
    const uploads: Seen[] = []
    const { ctx, call } = makeContext(
      {
        'files.getUploadURLExternal': { upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F9' },
        'files.completeUploadExternal': { files: [{ id: 'F9', permalink: 'https://example.slack.com/files/U/F9/a.txt' }] },
        'users.list': { members: [{ id: 'U1', name: 'alice', profile: {} }] },
        'conversations.open': { channel: { id: 'D1' } }
      },
      {
        files,
        fetch:
          fetch ??
          (async (url, init) => {
            uploads.push({ url, init })
            return new Response('OK', { status: 200 })
          })
      }
    )
    return { files, work, uploads, ctx, call }
  }

  it('uploads through the external upload flow into a thread or a DM, without the token', async () => {
    const { work, uploads, ctx, call } = setup()
    const path = join(work, 'a.txt')
    writeFileSync(path, 'hello')
    const res = await slackAttach(ctx, { channel: 'C1', file_path: path, thread_ts: '1765000000.000100', text: 'here', title: 'A' })
    expect(res).toEqual({
      file_id: 'F9',
      channel: 'C1',
      thread_ts: '1765000000.000100',
      filename: 'a.txt',
      size: 5,
      permalink: 'https://example.slack.com/files/U/F9/a.txt'
    })
    expect(call.calls.find((c) => c.method === 'files.getUploadURLExternal')!.args).toEqual({ filename: 'a.txt', length: 5 })
    expect(call.calls.find((c) => c.method === 'files.completeUploadExternal')!.args).toEqual({
      files: JSON.stringify([{ id: 'F9', title: 'A' }]),
      channel_id: 'C1',
      thread_ts: '1765000000.000100',
      initial_comment: 'here'
    })
    expect(uploads[0]!.url).toBe('https://files.slack.com/upload/v1/abc')
    expect(JSON.stringify(uploads[0]!.init!.headers)).not.toContain('xoxb')
    expect((await slackAttach(ctx, { channel: '@alice', file_path: path, filename: 'b.txt' })).channel).toBe('D1')
  })

  it('refuses files outside the roots, symlinks out of them, secrets and protected files', async () => {
    const { files, work, ctx, call } = setup()
    const outside = join(dirname(work), 'outside.txt')
    writeFileSync(outside, 'secret')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: outside })).rejects.toThrow('uploads may only come from')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, '..', 'outside.txt') })).rejects.toThrow('uploads may only come from')
    symlinkSync(outside, join(work, 'innocent.txt'))
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, 'innocent.txt') })).rejects.toThrow('uploads may only come from')
    writeFileSync(join(work, '.env'), 'SLACK_BOT_TOKEN=x')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, '.env') })).rejects.toThrow('hidden files')
    mkdirSync(join(work, '.config', 'gh'), { recursive: true })
    writeFileSync(join(work, '.config', 'gh', 'hosts.yml'), 'x')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, '.config', 'gh', 'hosts.yml') })).rejects.toThrow('hidden files')
    writeFileSync(join(work, 'server.pem'), 'x')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, 'server.pem') })).rejects.toThrow('secret or key')
    mkdirSync(join(work, 'gcloud'))
    writeFileSync(join(work, 'gcloud', 'creds.json'), 'x')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, 'gcloud', 'creds.json') })).rejects.toThrow('credentials folder')
    const db = join(work, 'connector.db')
    writeFileSync(db, 'x')
    const guarded = makeContext({}, { files: { ...files, protectedFiles: [db] } })
    await expect(slackAttach(guarded.ctx, { channel: 'C1', file_path: db })).rejects.toThrow('own files')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, 'missing.txt') })).rejects.toThrow('No such file')
    await expect(slackAttach(ctx, { channel: 'C1', file_path: work })).rejects.toThrow('Not a regular file')
    writeFileSync(join(work, 'big.bin'), Buffer.alloc(files.maxAttachBytes + 1))
    await expect(slackAttach(ctx, { channel: 'C1', file_path: join(work, 'big.bin') })).rejects.toThrow('upload limit')
    expect(call.calls.some((c) => c.method.startsWith('files.'))).toBe(false)
    expect(sensitiveReason('/Users/me/Library/Application Support/Claude/config.json', [], ['/Users/me'])).toContain('app data')
    expect(sensitiveReason('/Users/me/work/report.pdf', [], ['/Users/me'])).toBeNull()
    expect(sensitiveReason('/srv/db/connector.db-wal', ['/srv/db/connector.db-wal'])).toContain('own files')
  })

  it('refuses an upload link that is not on Slack', async () => {
    const { work, ctx, uploads } = setup()
    const path = join(work, 'a.txt')
    writeFileSync(path, 'hello')
    const bad = makeContext(
      { 'files.getUploadURLExternal': { upload_url: 'https://evil.example.com/up', file_id: 'F9' } },
      { files: ctx.files }
    )
    await expect(slackAttach(bad.ctx, { channel: 'C1', file_path: path })).rejects.toThrow('unexpected upload link')
    expect(uploads).toEqual([])
  })
})

describe('slack_reply file_paths', () => {
  it('passes the upload checks for every file before anything is sent, then shares them in the thread', async () => {
    const files = tempLimits()
    const work = files.attachRoots[0]!
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, '.env'), 'x')
    writeFileSync(join(work, 'ok.txt'), 'x')
    const uploads: Seen[] = []
    const { ctx, call } = makeContext(
      {
        'files.getUploadURLExternal': { upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F9' },
        'files.completeUploadExternal': { files: [{ id: 'F9' }] }
      },
      { files, fetch: fileFetch('OK', uploads) }
    )
    const deps = { slack: fakeSlack(), store: new Store(':memory:'), ctx }
    const args = { channel: 'C1', thread_ts: '1.0', text: 'report' }
    await expect(slackReply(deps, { ...args, file_paths: [join(work, 'ok.txt'), join(work, '.env')] })).rejects.toThrow('hidden files')
    await expect(slackReply(deps, { ...args, file_paths: [join(work, 'nope.txt')] })).rejects.toThrow('No such file')
    expect(call.calls).toEqual([])
    expect(await slackReply(deps, { ...args, file_paths: [join(work, 'ok.txt')] })).toEqual({ files: 1 })
    expect(call.calls.at(-1)).toEqual({
      method: 'files.completeUploadExternal',
      args: { files: JSON.stringify([{ id: 'F9', title: 'ok.txt' }]), channel_id: 'C1', thread_ts: '1.0', initial_comment: 'report' }
    })
    expect(JSON.stringify(uploads[0]!.init!.headers)).not.toContain('Authorization')
  })
})
