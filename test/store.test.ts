import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/store.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Store', () => {
  it('maps a thread to its Orca chat and keeps it across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-'))
    dirs.push(dir)
    const path = join(dir, 'nested', 'connector.db')
    const store = new Store(path)
    store.join('C1', '100.1', 'chat-a')
    store.join('C1', '100.1')
    store.join('C2', '100.1', 'chat-b')
    store.close()

    const reopened = new Store(path)
    expect(reopened.getChatId('C1', '100.1')).toBe('chat-a')
    expect(reopened.getChatId('C2', '100.1')).toBe('chat-b')
    expect(reopened.getChatId('C1', '999.9')).toBeNull()
    expect(reopened.findThreadByChat('chat-b')?.channel_id).toBe('C2')
    reopened.close()
  })

  it('leaving stops participation until the next join, and keeps the chat', () => {
    const store = new Store(':memory:')
    store.join('C1', '1.0', 'chat-a')
    expect(store.isParticipating('C1', '1.0')).toBe(true)
    store.leave('C1', '1.0')
    expect(store.isParticipating('C1', '1.0')).toBe(false)
    store.join('C1', '1.0')
    expect(store.isParticipating('C1', '1.0')).toBe(true)
    expect(store.getChatId('C1', '1.0')).toBe('chat-a')
    store.leave('C9', '5.0')
    expect(store.getThread('C9', '5.0')?.participating).toBe(0)
  })

  it('sees each event once', () => {
    const store = new Store(':memory:')
    expect(store.markSeen('C1:1.0')).toBe(true)
    expect(store.markSeen('C1:1.0')).toBe(false)
  })
})
