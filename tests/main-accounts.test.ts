/**
 * Tests for the account registry and the session probe.
 *
 * This is where the multi-account contract actually lives, so the cases below are
 * the ones that would silently corrupt a session if they regressed:
 *
 *  - which environment selects an account (and that the legacy `~/.ipatool`
 *    fallback can never be reached);
 *  - that a machine-wide credential slot is read before it is written, and that
 *    the lease is released even when the command throws;
 *  - that a shared slot is serialised, because two accounts cannot be "current"
 *    at the same time;
 *  - that `verifySession` distinguishes "signed out" from "somebody else's
 *    session" from "could not check", instead of collapsing them into one error.
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountInfo } from '@shared/types'

const mocks = vi.hoisted(() => ({
  root: '',
  home: '',
  encryptionAvailable: true,
  failRemoval: false,
  slot: null as string | null,
  bridgeAvailable: true,
  writes: [] as string[],
  reads: 0,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: vi.fn(async (...args: Parameters<typeof actual.rm>) => {
      if (mocks.failRemoval) throw new Error('synthetic disk failure')
      return actual.rm(...args)
    }),
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => path.join(mocks.root, name),
    isReady: () => false,
    getLocale: () => 'en-US',
  },
  safeStorage: {
    isEncryptionAvailable: () => mocks.encryptionAvailable,
    encryptString: (value: string) => Buffer.from(`enc<${value}>`, 'utf8'),
    decryptString: (buffer: Buffer) => {
      const text = buffer.toString('utf8')
      const match = text.match(/^enc<([\s\S]*)>$/)
      if (!match) throw new Error('bad ciphertext')
      return match[1] ?? ''
    },
  },
}))

// The legacy-directory test needs a home directory of its own: `~/.ipatool` is
// the one path the app may move, and a test must never touch the real one.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = (): string => mocks.home
  return { ...actual, default: { ...actual, homedir }, homedir }
})

vi.mock('@main/keyringSlot', () => ({
  slotBridge: async () => ({
    kind: 'macos-security',
    tool: '/usr/bin/security',
    available: mocks.bridgeAvailable,
    detail: 'test bridge',
  }),
  readSlot: async () => {
    mocks.reads += 1
    return { raw: mocks.slot, bridge: { available: mocks.bridgeAvailable } }
  },
  writeSlot: async (data: string) => {
    mocks.writes.push(data)
    mocks.slot = data
    return { ok: true, detail: '' }
  },
}))

const accountInfo = vi.hoisted(() => ({
  impl: async (): Promise<AccountInfo> => ({ name: 'Me', email: 'me@example.com' }),
}))

vi.mock('@main/api', () => ({
  // Mirrors the real signature closely enough that call sites keep type-checking
  // against the production class.
  ApiError: class ApiError extends Error {
    readonly code: string
    constructor(message: string, code: string, _taskId = '', _exitCode: number | null = null) {
      super(message)
      this.name = 'ApiError'
      this.code = code
    }
  },
  ipatoolApi: {
    accountInfo: () => accountInfo.impl(),
  },
}))

import {
  AccountError,
  AccountRegistry,
  accounts,
  accountsRoot,
  encryptedStateDirFor,
  homeDirFor,
  stateDirFor,
} from '@main/accounts'
import { ApiError } from '@main/api'
import { decryptSecret, settingsStore, SettingsStore } from '@main/settings'
import { afterLogin, verifySession } from '@main/session'

function registry(): AccountRegistry {
  const store = settingsStore
  store.init()
  return new AccountRegistry()
}

function record(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    email: 'me@example.com',
    name: 'Me',
    passwordToken: 'tok',
    directoryServicesIdentifier: '12345',
    storeFront: '143441-1,29',
    password: 'hunter2',
    pod: 'p1',
    ...over,
  })
}

beforeEach(() => {
  mocks.root = mkdtempSync(path.join(os.tmpdir(), 'ipatool-accounts-'))
  mocks.home = mkdtempSync(path.join(os.tmpdir(), 'ipatool-home-'))
  // Electron creates userData before anything writes to it; a fire-and-forget
  // settings save from the previous test would otherwise land here and complain.
  mkdirSync(path.join(mocks.root, 'userData'), { recursive: true })
  mocks.encryptionAvailable = true
  mocks.failRemoval = false
  mocks.slot = null
  mocks.bridgeAvailable = true
  mocks.writes = []
  mocks.reads = 0
})

/** Reads an account that the test just created, failing loudly if it is gone. */
function required<T>(value: T | null): T {
  if (value === null) throw new Error('expected a value')
  return value
}

describe('independent encrypted account sessions', () => {
  it('inherits encrypted storage for new accounts with a fresh key and without the shared slot', async () => {
    const reg = registry()
    await reg.init()
    const first = reg.activeId
    await reg.setCredentialStorage(first, 'encrypted-file')
    reg.markIdentity(first, { name: 'First', email: 'first@example.invalid', dsid: '' })
    const originalKey = decryptSecret(reg.active().encryptedSessionKey!)
    const reads = mocks.reads
    const writes = mocks.writes.length
    const next = reg.add()
    expect(next.id).not.toBe(first)
    expect(next.credentialStorage).toBe('encrypted-file')
    const nextKey = decryptSecret(next.encryptedSessionKey!)
    expect(nextKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(nextKey).not.toBe(originalKey)
    const lease = await reg.acquire(next.id, { forLogin: true })
    expect(lease.encryptedSession).toBe(true)
    expect(lease.env.XDG_STATE_HOME).toBe(encryptedStateDirFor(next.id))
    lease.release()
    expect(mocks.reads).toBe(reads)
    expect(mocks.writes).toHaveLength(writes)
    await settingsStore.persistNow()
    const restored = new SettingsStore()
    await restored.load()
    expect(restored.getInternal().accounts.find((p) => p.id === next.id)?.credentialStorage).toBe(
      'encrypted-file',
    )
  })

  it('does not reuse an empty slot with a different storage mode', async () => {
    const reg = registry()
    await reg.init()
    const original = reg.activeId
    const selected = reg.create('selected')
    await reg.setCredentialStorage(selected.id, 'encrypted-file')
    const next = reg.add()
    expect(next.id).not.toBe(original)
    expect(next.id).not.toBe(selected.id)
    expect(next.credentialStorage).toBe('encrypted-file')
    expect(reg.get(original)?.credentialStorage).toBe('system')
  })

  it('retains the last account’s storage policy without reusing its encryption key', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    await reg.setCredentialStorage(id, 'encrypted-file')
    const originalKey = reg.active().encryptedSessionKey
    await reg.ensureDirs(reg.active())
    mocks.encryptionAvailable = false
    await expect(reg.remove(id)).rejects.toThrow('unavailable')
    expect(reg.activeId).toBe(id)
    expect((await stat(encryptedStateDirFor(id))).isDirectory()).toBe(true)
    mocks.encryptionAvailable = true
    await reg.remove(id)
    expect(reg.activeId).not.toBe(id)
    expect(reg.active().credentialStorage).toBe('encrypted-file')
    expect(reg.active().encryptedSessionKey).not.toBe(originalKey)
    expect(decryptSecret(reg.active().encryptedSessionKey!)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect((await reg.snapshot()).accounts).toHaveLength(0)
    const restarted = new SettingsStore()
    await restarted.load()
    expect(restarted.getInternal().activeAccountId).toBe(reg.activeId)
    expect(restarted.getInternal().accounts.some((account) => account.id === id)).toBe(false)
  })

  it('does not fall back to system storage if a new encrypted key cannot be protected', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    await reg.setCredentialStorage(id, 'encrypted-file')
    mocks.encryptionAvailable = false
    expect(() => reg.create('next')).toThrow('unavailable')
    expect(reg.list()).toHaveLength(1)
    expect(reg.activeId).toBe(id)
    expect(reg.active().credentialStorage).toBe('encrypted-file')
  })

  it('keeps independent encryption after deleting the only visible account with an unused system slot left over', async () => {
    const reg = registry()
    await reg.init()
    const unusedSystem = reg.activeId
    const encrypted = reg.create('')
    await reg.setCredentialStorage(encrypted.id, 'encrypted-file')
    reg.markIdentity(encrypted.id, { name: 'Only visible', email: 'only@example.invalid', dsid: '' })
    expect((await reg.snapshot()).accounts).toHaveLength(1)
    await reg.remove(encrypted.id)
    expect(reg.activeId).not.toBe(unusedSystem)
    expect(reg.activeId).not.toBe(encrypted.id)
    expect(reg.active().credentialStorage).toBe('encrypted-file')
    expect((await reg.snapshot()).accounts).toHaveLength(0)
    expect(reg.add().id).toBe(reg.activeId)
  })

  it('keeps the account and releases its lock when its directory cannot be removed', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    await reg.setCredentialStorage(id, 'encrypted-file')
    const sessionDir = encryptedStateDirFor(id)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(path.join(sessionDir, 'account.enc'), 'synthetic encrypted data')
    mocks.failRemoval = true
    await expect(reg.remove(id)).rejects.toMatchObject({ code: 'disk' })
    expect(reg.get(id)).not.toBeNull()
    expect(await readFile(path.join(sessionDir, 'account.enc'), 'utf8')).toBe(
      'synthetic encrypted data',
    )
    mocks.failRemoval = false
    await expect(reg.remove(id)).resolves.toMatchObject({ removedDir: true })
    expect(reg.get(id)).toBeNull()
  })

  it('keeps an account intact while an operation still holds its session', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    await reg.setCredentialStorage(id, 'encrypted-file')
    const lease = await reg.acquire(id)
    await expect(reg.remove(id)).rejects.toMatchObject({ code: 'profile-busy' })
    expect(reg.get(id)).not.toBeNull()
    lease.release()
    await expect(reg.remove(id)).resolves.toMatchObject({ removedDir: true })
    expect(reg.get(id)).toBeNull()
  })
  it('preserves both sessions, wraps distinct account keys, and restores each identity on rollback', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    reg.markIdentity(id, { email: 'legacy@example.com', dsid: 'legacy-id', name: 'Original' })
    const originalDir = stateDirFor(id)
    await mkdir(path.join(originalDir, 'ipatool'), { recursive: true })
    await writeFile(path.join(originalDir, 'ipatool', 'cookies'), 'legacy-cookie')
    await reg.saveSnapshot(reg.active(), record())
    await reg.setCredentialStorage(id, 'encrypted-file')
    expect(reg.active()).toMatchObject({ email: '', credentialStorage: 'encrypted-file' })
    expect(reg.view(reg.active()).credentialStore).toBe('file')
    const key = decryptSecret(reg.active().encryptedSessionKey!)
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(settingsStore.get().accounts[0]?.encryptedSessionKey).toBe('')
    const readsBefore = mocks.reads
    const lease = await reg.acquire(id)
    expect(lease.encryptedSession).toBe(true)
    expect(lease.env.XDG_STATE_HOME).toBe(encryptedStateDirFor(id))
    expect(lease.passphrase).toBe(key)
    expect(mocks.reads).toBe(readsBefore)
    lease.release()
    expect(lease.passphrase).toBe('')
    reg.markIdentity(id, { email: 'legacy@example.com', dsid: 'encrypted-id', name: 'Encrypted' })
    await reg.clearSnapshot(reg.active())
    expect(await reg.readSnapshot(reg.active())).not.toBeNull()
    await reg.setCredentialStorage(id, 'system')
    expect(reg.active()).toMatchObject({
      email: 'legacy@example.com',
      dsid: 'legacy-id',
      name: 'Original',
    })
    expect(await readFile(path.join(originalDir, 'ipatool', 'cookies'), 'utf8')).toBe(
      'legacy-cookie',
    )
    await reg.setCredentialStorage(id, 'encrypted-file')
    expect(reg.active()).toMatchObject({ dsid: 'encrypted-id', name: 'Encrypted' })
    expect(decryptSecret(reg.active().encryptedSessionKey!)).toBe(key)
    const second = reg.create('second')
    await reg.setCredentialStorage(second.id, 'encrypted-file')
    expect(decryptSecret(reg.active().encryptedSessionKey!)).not.toBe(key)
    await settingsStore.persistNow()
    const saved = await readFile(settingsStore.filePath, 'utf8')
    expect(saved).not.toContain(key)
    const restored = new SettingsStore()
    restored.init()
    await restored.load()
    expect(restored.getInternal().accounts.find((a) => a.id === id)?.credentialStorage).toBe(
      'encrypted-file',
    )
    expect(
      decryptSecret(restored.getInternal().accounts.find((a) => a.id === id)!.encryptedSessionKey!),
    ).toBe(key)
  })

  it('fails closed without OS protection and never changes the legacy passphrase policy', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    mocks.encryptionAvailable = false
    await expect(reg.setCredentialStorage(id, 'encrypted-file')).rejects.toThrow('unavailable')
    expect(reg.active().credentialStorage ?? 'system').toBe('system')
    expect(settingsStore.getInternal().passphraseMode).toBe('auto')
    mocks.encryptionAvailable = true
    await reg.setCredentialStorage(id, 'encrypted-file')
    mocks.encryptionAvailable = false
    await expect(reg.acquire(id)).rejects.toThrow('unavailable')
    expect(settingsStore.getInternal().passphraseMode).toBe('auto')
    mocks.encryptionAvailable = true
    settingsStore.replaceAccounts(
      reg.list().map((p) => ({ ...p, encryptedSessionKey: 'enc:v1:broken' })),
      id,
    )
    await expect(reg.acquire(id)).rejects.toThrow('cannot be unlocked')
    await reg.setCredentialStorage(id, 'system')
    await expect(reg.setCredentialStorage(id, 'encrypted-file')).rejects.toThrow(
      'cannot be unlocked',
    )
  })

  it('restores the active encrypted profile, key and alternate identity across a settings reload', async () => {
    const reg = registry()
    await reg.init()
    const first = reg.activeId
    reg.markIdentity(first, { name: 'Legacy Name', email: 'old@example.com', dsid: 'old-id' })
    await reg.setCredentialStorage(first, 'encrypted-file')
    reg.markIdentity(first, {
      name: 'Encrypted Name',
      email: 'same@example.com',
      dsid: 'encrypted-id',
    })
    reg.setRemark(first, 'encrypted session')
    const key = reg.get(first)!.encryptedSessionKey
    const other = reg.create('system session')
    await reg.setCredentialStorage(other.id, 'system')
    reg.markIdentity(other.id, {
      name: 'System Name',
      email: 'same@example.com',
      dsid: 'system-id',
    })
    reg.activate(first)
    settingsStore.update({ theme: 'light', emailHistory: ['same@example.com'] })
    await settingsStore.persistNow()
    await settingsStore.load()
    const restarted = new AccountRegistry()
    await restarted.init()
    expect(restarted.activeId).toBe(first)
    expect(restarted.get(first)).toMatchObject({
      name: 'Encrypted Name',
      email: 'same@example.com',
      credentialStorage: 'encrypted-file',
      encryptedSessionKey: key,
      remark: 'encrypted session',
      alternateSession: { name: 'Legacy Name', email: 'old@example.com', dsid: 'old-id' },
    })
    expect(restarted.get(other.id)).toMatchObject({
      name: 'System Name',
      credentialStorage: 'system',
      remark: 'system session',
    })
    const reads = mocks.reads
    const lease = await restarted.acquire(first, { touch: false })
    expect(lease.passphrase).toBe(decryptSecret(key!))
    expect(lease.encryptedSession).toBe(true)
    lease.release()
    expect(mocks.reads).toBe(reads)
    expect((await restarted.snapshot()).accounts).toHaveLength(2)
  })

  it('does not generate a replacement key over orphaned encrypted files', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    const dir = path.join(encryptedStateDirFor(id), 'ipatool')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'cookies.enc'), 'orphaned ciphertext')
    await expect(reg.setCredentialStorage(id, 'encrypted-file')).rejects.toThrow('key is missing')
    expect(await readFile(path.join(dir, 'cookies.enc'), 'utf8')).toBe('orphaned ciphertext')
  })

  it('serializes one account, keeps other accounts independent, and blocks switching during a lease', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    await reg.setCredentialStorage(id, 'encrypted-file')
    const first = await reg.acquire(id)
    let granted = false
    const waiting = reg.acquire(id).then((lease) => {
      granted = true
      return lease
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(granted).toBe(false)
    await expect(reg.setCredentialStorage(id, 'system')).rejects.toThrow('running commands')
    const other = reg.create('other')
    await reg.setCredentialStorage(other.id, 'encrypted-file')
    const independent = await reg.acquire(other.id)
    independent.release()
    first.release()
    first.release()
    const second = await waiting
    expect(granted).toBe(true)
    second.release()
    await expect(reg.setCredentialStorage(id, 'system')).resolves.toBeUndefined()
    await expect(reg.setCredentialStorage(id, 'bad' as never)).rejects.toThrow('Invalid')
  })

  it('rolls back the selected mode when its key cannot be persisted', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    const persist = vi
      .spyOn(settingsStore, 'persistNow')
      .mockRejectedValueOnce(new Error('disk full'))
    await expect(reg.setCredentialStorage(id, 'encrypted-file')).rejects.toThrow('disk full')
    expect(reg.active().credentialStorage ?? 'system').toBe('system')
    persist.mockRestore()
  })

  it('persists the confirmed Patch routing with encrypted storage and restores both on disk failure', async () => {
    const reg = registry()
    await reg.init()
    const old = {
      defaultEngine: 'nightly',
      engineVersion: '2.8.1',
      moduleEngines: { search: '2.8.0', purchases: '', versions: '', download: 'nightly' },
    }
    settingsStore.update(old)
    const routing = {
      defaultEngine: 'stable-patch',
      engineVersion: 'stable-patch',
      moduleEngines: { search: '', purchases: '', versions: '', download: '' },
    }
    const persist = vi
      .spyOn(settingsStore, 'persistNow')
      .mockRejectedValueOnce(new Error('disk full'))
    await expect(reg.setCredentialStorage(reg.activeId, 'encrypted-file', routing)).rejects.toThrow(
      'disk full',
    )
    expect(settingsStore.getInternal()).toMatchObject(old)
    expect(reg.active().credentialStorage ?? 'system').toBe('system')
    persist.mockRestore()
    await reg.setCredentialStorage(reg.activeId, 'encrypted-file', routing)
    const restored = new SettingsStore()
    await restored.load()
    expect(restored.getInternal()).toMatchObject(routing)
    expect(restored.getInternal().accounts[0]?.credentialStorage).toBe('encrypted-file')
  })

  it('pins storage until post-command bookkeeping finishes, including errors', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    let complete!: () => void
    const operation = reg.withSessionOperation(
      id,
      () =>
        new Promise<void>((resolve) => {
          complete = resolve
        }),
    )
    await expect(reg.setCredentialStorage(id, 'encrypted-file')).rejects.toThrow('running commands')
    complete()
    await operation
    await expect(
      reg.withSessionOperation(id, async () => {
        throw new Error('bookkeeping failed')
      }),
    ).rejects.toThrow('bookkeeping failed')
    await reg.setCredentialStorage(id, 'encrypted-file')
  })

  it('rejects an opposite switch while the first switch is pending', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    const change = reg.setCredentialStorage(id, 'encrypted-file')
    await expect(reg.setCredentialStorage(id, 'system')).rejects.toThrow('being changed')
    await expect(reg.withSessionOperation(id, async () => {})).rejects.toThrow('being changed')
    await change
    expect(reg.active().credentialStorage).toBe('encrypted-file')
  })
})

describe('login session reuse', () => {
  it('reauthenticates the existing encrypted Apple ID without copying keys or changing another identity', async () => {
    const reg = registry()
    await reg.init()
    const existing = reg.activeId
    await reg.setCredentialStorage(existing, 'encrypted-file')
    reg.markIdentity(existing, { name: 'Same name', email: 'me@example.invalid', dsid: 'known-id' })
    reg.setRemark(existing, 'keep my note')
    const savedKey = reg.get(existing)!.encryptedSessionKey
    const draft = reg.add()
    const draftKey = draft.encryptedSessionKey
    const resolved = await reg.withLoginSession(draft.id, '  ME@EXAMPLE.INVALID  ', async (id) => {
      reg.markIdentity(id, { name: 'Updated name', email: 'me@example.invalid', dsid: 'known-id' })
      return id
    })
    expect(resolved).toBe(existing)
    expect(reg.get(existing)).toMatchObject({ encryptedSessionKey: savedKey, remark: 'keep my note', name: 'Updated name' })
    expect(reg.get(draft.id)).toMatchObject({ email: '', encryptedSessionKey: draftKey })
    expect((await reg.snapshot()).accounts).toHaveLength(1)
    expect(mocks.reads).toBe(0)
    expect(mocks.writes).toHaveLength(0)
  })

  it('keeps the original and independent storage sessions separate and does not match display names', async () => {
    const reg = registry()
    await reg.init()
    const original = reg.activeId
    reg.markIdentity(original, { name: 'Same name', email: 'me@example.invalid', dsid: '' })
    const encrypted = reg.create('')
    await reg.setCredentialStorage(encrypted.id, 'encrypted-file')
    expect(await reg.withLoginSession(encrypted.id, 'me@example.invalid', async (id) => id)).toBe(encrypted.id)
    reg.markIdentity(encrypted.id, { name: 'Same name', email: 'other@example.invalid', dsid: '' })
    expect(await reg.withLoginSession(encrypted.id, 'me@example.invalid', async (id) => id)).toBe(encrypted.id)
    expect(await reg.withLoginSession(original, '', async (id) => id)).toBe(original)
  })

  it('serializes simultaneous logins so the second attempt reuses the first verified identity', async () => {
    const reg = registry()
    await reg.init()
    const first = reg.activeId
    await reg.setCredentialStorage(first, 'encrypted-file')
    const second = reg.create('')
    let started!: () => void
    let finish!: () => void
    const entered = new Promise<void>((resolve) => { started = resolve })
    const waiting = new Promise<void>((resolve) => { finish = resolve })
    const one = reg.withLoginSession(first, 'same@example.invalid', async (id) => {
      started()
      await waiting
      reg.markIdentity(id, { name: 'Same', email: 'same@example.invalid', dsid: '' })
      return id
    })
    await entered
    let secondStarted = false
    const two = reg.withLoginSession(second.id, 'SAME@example.invalid', async (id) => { secondStarted = true; return id })
    expect(secondStarted).toBe(false)
    await expect(reg.remove(first)).rejects.toMatchObject({ code: 'profile-busy' })
    await expect(reg.remove(second.id)).rejects.toMatchObject({ code: 'profile-busy' })
    finish()
    expect(await one).toBe(first)
    expect(await two).toBe(first)
    expect((await reg.snapshot()).accounts).toHaveLength(1)
  })

  it('releases both session pins after a failed reused login so another attempt or removal can proceed', async () => {
    const reg = registry()
    await reg.init()
    const existing = reg.activeId
    await reg.setCredentialStorage(existing, 'encrypted-file')
    reg.markIdentity(existing, { name: 'Existing', email: 'same@example.invalid', dsid: '' })
    const draft = reg.add()
    await expect(reg.withLoginSession(draft.id, 'same@example.invalid', async () => {
      throw new Error('synthetic login failure')
    })).rejects.toThrow('synthetic login failure')
    expect(reg.activeId).toBe(draft.id)
    expect(await reg.withLoginSession(draft.id, 'same@example.invalid', async (id) => id)).toBe(existing)
    await expect(reg.remove(draft.id)).resolves.toMatchObject({ removedDir: true })
    await expect(reg.remove(existing)).resolves.toMatchObject({ removedDir: true })
  })
})

describe('AccountRegistry: naming and env', () => {
  it('materialises exactly one account on init', async () => {
    const reg = registry()
    await reg.init()
    const list = reg.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.name).toBe('Account 1')
    expect(reg.activeId).toBe(list[0]?.id)
    // A second init must not add another account.
    await reg.init()
    expect(reg.list()).toHaveLength(1)
  })

  it('lays each account out under its own state and home directory', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    expect(stateDirFor(profile.id).startsWith(accountsRoot())).toBe(true)
    expect(homeDirFor(profile.id).startsWith(accountsRoot())).toBe(true)
    expect(stateDirFor(profile.id)).not.toBe(homeDirFor(profile.id))
  })

  it('selects the session with XDG_STATE_HOME and sandboxes the home directory', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    const env = reg.envFor(profile)

    // cmd/state_directory.go accepts XDG_STATE_HOME only when it is absolute, so
    // the appends it makes have to land somewhere real.
    expect(path.isAbsolute(env.XDG_STATE_HOME ?? '')).toBe(true)
    expect(env.XDG_STATE_HOME).toBe(stateDirFor(profile.id))

    // Upstream prefers $HOME/.ipatool whenever it exists, which would put every
    // account back on one session - hence the sandbox.
    const home = homeDirFor(profile.id)
    if (process.platform === 'win32') {
      expect(`${env.HOMEDRIVE}${env.HOMEPATH}`).toBe(home)
      expect(env.HOME).toBeUndefined()
    } else if (process.platform === 'darwin') {
      // Keychain Services needs the real HOME; XDG_STATE_HOME does the isolation.
      expect(env.HOME).toBeUndefined()
      expect(env.HOMEDRIVE).toBeUndefined()
    } else {
      expect(env.HOME).toBe(home)
    }
  })

  it('drops the home sandbox when the user turns it off', async () => {
    const reg = registry()
    await reg.init()
    settingsStore.update({ isolateSessionHome: false })
    const env = reg.envFor(reg.active())
    expect(env.HOME).toBeUndefined()
    expect(env.HOMEDRIVE).toBeUndefined()
    expect(env.XDG_STATE_HOME).toBeDefined()
  })

  it('adopts an existing ~/.ipatool session when the sandbox is off', async () => {
    settingsStore.init()
    settingsStore.update({ isolateSessionHome: false })

    // With the sandbox off, upstream would leave this directory in place and fall
    // back to it for *every* account - the app adopts it into the first one.
    const legacy = path.join(mocks.home, '.ipatool')
    await mkdir(legacy, { recursive: true })
    await writeFile(path.join(legacy, 'cookies'), 'legacy-session', 'utf8')

    const reg = new AccountRegistry()
    await reg.init()

    const adopted = path.join(stateDirFor(reg.active().id), 'ipatool', 'cookies')
    await expect(readFile(adopted, 'utf8')).resolves.toBe('legacy-session')
    await expect(stat(legacy)).rejects.toThrow()
    expect((await reg.snapshot()).legacy?.adopted).toBe(true)
  })

  it('parks a legacy session instead of merging it when the account already has state', async () => {
    settingsStore.init()
    settingsStore.update({ isolateSessionHome: false })
    const legacy = path.join(mocks.home, '.ipatool')
    await mkdir(legacy, { recursive: true })

    // First run adopts it ...
    const first = new AccountRegistry()
    await first.init()
    // ... so a second, re-created legacy directory can only be parked, never
    // merged into the account that already owns a session.
    await mkdir(path.join(legacy, 'x'), { recursive: true })
    const second = new AccountRegistry()
    await second.init()

    const snapshot = await second.snapshot()
    expect(snapshot.legacy?.adopted).toBe(false)
    expect(snapshot.legacy?.quarantined).toContain(accountsRoot())
  })
})

describe('AccountRegistry: leases', () => {
  it('shares the first generated passphrase across simultaneous leases', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    reg.setCredentialStore(id, 'file')
    const staleProfile = required(reg.get(id))
    const leases = await Promise.all(Array.from({ length: 6 }, () => reg.acquire(id)))
    try {
      expect(new Set(leases.map((lease) => lease.passphrase)).size).toBe(1)
      expect(leases[0]!.passphrase.length).toBeGreaterThan(20)
      expect(required(reg.get(id)).passphrase).toBe(leases[0]!.passphrase)
      expect(await reg.passphraseFor(staleProfile)).toBe(leases[0]!.passphrase)
    } finally {
      for (const lease of leases) lease.release()
    }
  })

  it('hands out an environment and a per-account passphrase without locking on Windows', async () => {
    const reg = registry()
    await reg.init()
    // The file backend is scoped to the state directory, so no slot is involved.
    reg.setCredentialStore(reg.activeId, 'file')

    const lease = await reg.acquire()
    expect(lease.env.XDG_STATE_HOME).toBe(stateDirFor(lease.account.id))
    expect(lease.passphrase.length).toBeGreaterThan(20)
    expect(mocks.writes).toHaveLength(0)
    lease.release()
  })

  it('generates a distinct passphrase per account and reuses it afterwards', async () => {
    const reg = registry()
    await reg.init()
    // This test is about passphrases, not the macOS shared keychain slot.
    reg.setCredentialStore(reg.activeId, 'file')
    const first = await reg.acquire()
    const second = await reg.acquire()
    expect(second.passphrase).toBe(first.passphrase)

    // A second account only exists once the first one has an identity - `add()`
    // reuses a slot that has never been signed in to.
    reg.markIdentity(first.account.id, { email: 'me@example.com', dsid: '', name: 'Me' })
    const other = reg.add()
    expect(other.id).not.toBe(first.account.id)

    reg.setCredentialStore(other.id, 'file')
    const third = await reg.acquire(other.id)
    expect(third.passphrase).not.toBe(first.passphrase)
  })

  it('leaves a slot that already holds this account alone', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    reg.markIdentity(id, { email: 'me@example.com', dsid: '12345', name: 'Me' })
    reg.setCredentialStore(id, 'os')
    await reg.saveSnapshot(required(reg.get(id)), record())
    mocks.slot = record()

    const lease = await reg.acquire(id)
    expect(mocks.writes).toHaveLength(0)
    lease.release()
  })

  it('restores this account into a slot that holds another one', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    reg.markIdentity(id, { email: 'me@example.com', dsid: '12345', name: 'Me' })
    reg.setCredentialStore(id, 'os')
    await reg.saveSnapshot(required(reg.get(id)), record())
    mocks.slot = record({ email: 'someone.else@example.com', directoryServicesIdentifier: '999' })

    const lease = await reg.acquire(id)
    expect(mocks.writes).toEqual([record()])
    lease.release()
  })

  it('keeps the incumbent account recoverable before taking the slot over', async () => {
    const reg = registry()
    await reg.init()
    const first = reg.activeId
    reg.markIdentity(first, { email: 'me@example.com', dsid: '12345', name: 'Me' })
    reg.setCredentialStore(first, 'os')
    await reg.saveSnapshot(required(reg.get(first)), record())

    // A second account is the slot's current occupant and has no saved copy yet.
    const second = reg.add('')
    reg.markIdentity(second.id, { email: 'other@example.com', dsid: '777', name: 'Other' })
    reg.setCredentialStore(second.id, 'os')
    const secondRecord = record({ email: 'other@example.com', directoryServicesIdentifier: '777' })
    mocks.slot = secondRecord

    const lease = await reg.acquire(first)
    // Switching away must not throw the incumbent's credentials away: on a
    // shared-slot platform the account *is* the slot entry.
    expect(await reg.readSnapshot(required(reg.get(second.id)))).toBe(secondRecord)
    expect(mocks.writes).toEqual([record()])
    lease.release()
  })

  it('attributes a shared-slot snapshot to the system profile when an encrypted profile has the same Apple ID', async () => {
    const reg = registry()
    await reg.init()
    const encrypted = reg.activeId
    await reg.setCredentialStorage(encrypted, 'encrypted-file')
    reg.markIdentity(encrypted, { name: 'Encrypted', email: 'me@example.com', dsid: '12345' })
    const dormant = record({ passwordToken: 'dormant-system-session' })
    await reg.saveSnapshot(reg.get(encrypted)!, dormant)
    const system = reg.create('system copy')
    await reg.setCredentialStorage(system.id, 'system')
    reg.markIdentity(system.id, { name: 'System', email: 'me@example.com', dsid: '12345' })
    reg.setCredentialStore(system.id, 'os')
    const target = reg.create('different account')
    reg.markIdentity(target.id, { name: 'Other', email: 'other@example.com', dsid: 'other-id' })
    reg.setCredentialStore(target.id, 'os')
    const targetRecord = record({
      email: 'other@example.com',
      directoryServicesIdentifier: 'other-id',
    })
    await reg.saveSnapshot(reg.get(target.id)!, targetRecord)
    mocks.slot = record({ passwordToken: 'current-system-session' })
    const current = mocks.slot
    const lease = await reg.acquire(target.id)
    lease.release()
    expect(await reg.readSnapshot(reg.get(encrypted)!)).toBe(dormant)
    expect(await reg.readSnapshot(reg.get(system.id)!)).toBe(current)
    expect(mocks.writes.at(-1)).toBe(targetRecord)
  })

  it('refuses to run when the slot holds a foreign session and nothing was saved', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    reg.setCredentialStore(profile.id, 'os')
    mocks.slot = record({ email: 'someone.else@example.com' })

    await expect(reg.acquire(profile.id)).rejects.toBeInstanceOf(AccountError)
    expect(mocks.writes).toHaveLength(0)
  })

  it('does not overwrite a slot it cannot explain', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    reg.setCredentialStore(profile.id, 'os')
    // No snapshot and an unreadable slot: guessing here would throw away whatever
    // the terminal CLI had stored.
    mocks.slot = null
    await expect(reg.acquire(profile.id)).rejects.toMatchObject({ code: 'session-mismatch' })
    expect(mocks.writes).toHaveLength(0)
  })

  it('serialises leases while the slot is shared', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    reg.markIdentity(id, { email: 'me@example.com', dsid: '12345', name: 'Me' })
    reg.setCredentialStore(id, 'os')
    await reg.saveSnapshot(required(reg.get(id)), record())
    mocks.slot = record()

    const held = await reg.acquire(id)
    let second = false
    const pending = reg.acquire(id).then((lease) => {
      second = true
      lease.release()
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(second).toBe(false) // the slot is still reserved
    held.release()
    await pending
    expect(second).toBe(true)
  })

  it('releases the slot when the caller finishes', async () => {
    const reg = registry()
    await reg.init()
    const id = reg.activeId
    reg.markIdentity(id, { email: 'me@example.com', dsid: '12345', name: 'Me' })
    reg.setCredentialStore(id, 'os')
    await reg.saveSnapshot(required(reg.get(id)), record())
    mocks.slot = record()

    // This is what api.execute() does in its `finally`: a leaked release would
    // wedge every later command behind the lock.
    const lease = await reg.acquire(id)
    lease.release()
    const again = await reg.acquire(id)
    again.release()
  })
})

describe('AccountRegistry: saved records', () => {
  it('stores the record encrypted and never in the clear', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    expect(await reg.saveSnapshot(profile, record())).toBe(true)
    expect(await reg.readSnapshot(profile)).toBe(record())

    const file = path.join(accountsRoot(), profile.id, 'account.enc')
    const raw = await readFile(file, 'utf8')
    // The record carries the Apple ID password - upstream marshals the whole
    // Account struct - so a cleartext copy would defeat the keyring entirely.
    expect(raw).not.toContain('hunter2')
    expect(raw.startsWith('enc:v1:')).toBe(true)
  })

  it('refuses to save anything that is not an account record', async () => {
    const reg = registry()
    await reg.init()
    expect(await reg.saveSnapshot(reg.active(), 'not json')).toBe(false)
    expect(await reg.saveSnapshot(reg.active(), '{}')).toBe(false)
  })

  it('refuses to write a record when encryption is unavailable', async () => {
    const reg = registry()
    await reg.init()
    mocks.encryptionAvailable = false
    expect(await reg.saveSnapshot(reg.active(), record())).toBe(false)
    expect(await reg.readSnapshot(reg.active())).toBeNull()
  })

  it('only adopts a slot occupant that is not clearly somebody else', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    reg.markIdentity(profile.id, { email: 'me@example.com', dsid: '', name: 'Me' })
    const known = required(reg.get(profile.id))

    mocks.slot = record({ email: 'someone.else@example.com' })
    expect(await reg.captureSlotIdentity(known)).toBe(false)

    mocks.slot = record()
    expect(await reg.captureSlotIdentity(known)).toBe(true)
    expect(await reg.readSnapshot(known)).toBe(record())
  })
})

describe('AccountRegistry: identity and removal', () => {
  it('updates a learned name while preserving the user-written remark', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.active()
    reg.markIdentity(profile.id, { email: 'me@example.com', dsid: '12345', name: 'Jane' })
    expect(reg.get(profile.id)?.name).toBe('Jane')
    expect(reg.get(profile.id)?.dsid).toBe('12345')

    reg.setRemark(profile.id, 'work')
    reg.markIdentity(profile.id, { email: 'me2@example.com', dsid: '12345', name: 'Someone' })
    expect(reg.get(profile.id)?.name).toBe('Someone')
    expect(reg.get(profile.id)?.remark).toBe('work')
  })

  it('hides a never-used slot and reuses it for the first sign-in', async () => {
    const reg = registry()
    await reg.init()

    // ipatool needs an account to exist before anything can run, but the user has
    // not created one: listing it would offer a nameless "Account 1" and make
    // "add account" look like it should start at "Account 2".
    expect((await reg.snapshot()).accounts).toEqual([])
    expect(reg.activeId).toBe(reg.list()[0]?.id)

    const first = reg.add()
    expect(first.id).toBe(reg.list()[0]?.id)
    expect(reg.list()).toHaveLength(1)
    expect(reg.activeId).toBe(first.id)

    // Still unused, so still hidden - and still reused on the next attempt.
    expect((await reg.snapshot()).accounts).toEqual([])
    expect(reg.add().id).toBe(first.id)
    expect(reg.list()).toHaveLength(1)

    // Once it has an identity it is a real account, and the next one is second.
    reg.markIdentity(first.id, { email: 'me@example.com', dsid: '', name: 'Me' })
    const views = (await reg.snapshot()).accounts
    expect(views.map((view) => view.id)).toEqual([first.id])
    expect(views[0]?.signedIn).toBe(true)

    const second = reg.add()
    expect(second.id).not.toBe(first.id)
    expect(second.name).toBe('Account 2')
    expect(reg.list()).toHaveLength(2)
  })

  it('lists an account whose session has gone, but keeps a note visible', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.add()

    // A note alone makes it the user's own entry, even before any sign-in.
    reg.setRemark(profile.id, 'work')
    expect((await reg.snapshot()).accounts.map((view) => view.id)).toEqual([profile.id])

    // ...and an account that recorded an identity stays listed when it is signed
    // out again (revoke clears the identity, the note keeps it around).
    reg.setRemark(profile.id, '')
    reg.markIdentity(profile.id, { email: 'me@example.com', dsid: '', name: 'Me' })
    expect((await reg.snapshot()).accounts).toHaveLength(1)
  })

  it('removes only its own managed directory', async () => {
    const reg = registry()
    await reg.init()
    const profile = reg.add('')
    await reg.ensureDirs(profile)
    const dir = path.join(accountsRoot(), profile.id)

    const removed = await reg.remove(profile.id)
    expect(removed.removedDir).toBe(true)
    await expect(stat(dir)).rejects.toThrow()
    expect(reg.get(profile.id)).toBeNull()
    expect(reg.list()).toHaveLength(1)
  })

  it('replaces the last account instead of leaving none', async () => {
    const reg = registry()
    await reg.init()
    const only = reg.active()
    await reg.remove(only.id)
    expect(reg.list()).toHaveLength(1)
    expect(reg.list()[0]?.id).not.toBe(only.id)
    expect(reg.activeId).toBe(reg.list()[0]?.id)
  })
})

/**
 * The session layer talks to the process-wide registry, not to an instance, so
 * these cases use the same singleton the app does - with the settings store reset
 * first, since that is where the account list actually lives.
 */
describe('verifySession', () => {
  beforeEach(async () => {
    settingsStore.init()
    await accounts.init()
  })

  it('adopts the identity a session reports', async () => {
    accountInfo.impl = async () => ({ name: 'Me', email: 'Me@Example.com' })

    const id = accounts.activeId
    const check = await verifySession(id)
    expect(check.status).toBe('ok')
    expect(accounts.get(id)?.email).toBe('Me@Example.com')
    expect(accounts.get(id)?.name).toBe('Me')
  })

  it('treats a missing keyring item as "signed out", not as a failure', async () => {
    accountInfo.impl = async () => {
      // The exact wording both keyring backends produce for a missing item, which
      // `classifyError` maps to `not-signed-in`.
      throw new ApiError(
        'failed to get account: failed to get item: The specified item could not be found in the keyring',
        'not-signed-in',
        't1',
        1,
      )
    }

    const id = accounts.activeId
    const check = await verifySession(id)
    expect(check.status).toBe('signed-out')
    expect(accounts.get(id)?.email).toBe('')
  })

  it('keeps a remembered identity but clears signed-in UI state when its session is gone', async () => {
    const id = accounts.create('').id
    accounts.markIdentity(id, { name: 'Remembered', email: 'me@example.com', dsid: '' })
    accountInfo.impl = async () => {
      throw new ApiError('missing', 'not-signed-in', '', 1)
    }
    expect((await verifySession(id)).status).toBe('signed-out')
    expect(accounts.get(id)?.email).toBe('me@example.com')
    expect((await accounts.snapshot()).accounts.find((a) => a.id === id)?.signedIn).toBe(false)
    accountInfo.impl = async () => ({ name: 'Current', email: 'me@example.com' })
    await verifySession(id)
    expect((await accounts.snapshot()).accounts.find((a) => a.id === id)).toMatchObject({
      signedIn: true,
      name: 'Current',
    })
  })

  it('saves the new encrypted login identity durably without a previous Apple ID’s DSID', async () => {
    const id = accounts.create('').id
    accounts.markIdentity(id, { name: 'Old Name', email: 'old@example.com', dsid: 'old-dsid' })
    await accounts.setCredentialStorage(id, 'encrypted-file')
    accounts.markIdentity(id, {
      name: 'Old Encrypted Name',
      email: 'old@example.com',
      dsid: 'old-dsid',
    })
    accounts.setRemark(id, 'my note')
    const sealedKey = accounts.get(id)!.encryptedSessionKey
    const reads = mocks.reads
    await afterLogin(id, { name: 'New Name', email: 'new@example.com' })
    const restored = new SettingsStore()
    await restored.load()
    expect(restored.getInternal().activeAccountId).toBe(id)
    expect(restored.getInternal().accounts.find((a) => a.id === id)).toMatchObject({
      name: 'New Name',
      email: 'new@example.com',
      dsid: '',
      remark: 'my note',
      credentialStorage: 'encrypted-file',
      encryptedSessionKey: sealedKey,
      alternateSession: { name: 'Old Name', email: 'old@example.com', dsid: 'old-dsid' },
    })
    expect(mocks.reads).toBe(reads)
  })

  it('captures the newly logged-in OS identity and retains an unreadable-slot warning', async () => {
    const id = accounts.create('').id
    accounts.markIdentity(id, { name: 'Old Name', email: 'old@example.com', dsid: 'old-dsid' })
    accounts.setCredentialStore(id, 'os')
    mocks.slot = record({
      email: 'new@example.com',
      name: 'New Name',
      directoryServicesIdentifier: 'new-dsid',
    })
    await afterLogin(id, { name: 'New Name', email: 'new@example.com' })
    expect(accounts.get(id)).toMatchObject({
      name: 'New Name',
      dsid: 'new-dsid',
      email: 'new@example.com',
    })
    expect(await accounts.readSnapshot(accounts.get(id)!)).toBe(mocks.slot)
    mocks.slot = null
    await afterLogin(id, { name: 'New Name', email: 'new@example.com' })
    expect((await accounts.snapshot()).accounts.find((a) => a.id === id)?.conflict).toBe(
      'unreadable-slot',
    )
  })

  it('flags a session that answers as somebody else', async () => {
    const id = accounts.create('').id
    accounts.markIdentity(id, { email: 'me@example.com', dsid: '', name: 'Me' })
    accountInfo.impl = async () => ({ name: 'Them', email: 'them@example.com' })

    const check = await verifySession(id)
    expect(check.status).toBe('foreign')
    expect(check.expected).toBe('me@example.com')
    const view = (await accounts.snapshot()).accounts.find((entry) => entry.id === id)
    expect(view?.conflict).toBe('foreign-session')
    // The recorded identity is left alone: the conflict is reported, not "fixed".
    expect(accounts.get(id)?.email).toBe('me@example.com')
  })

  it('reports an unreachable engine as unverifiable', async () => {
    accountInfo.impl = async () => {
      throw new Error('ipatool is not installed')
    }
    const check = await verifySession(accounts.activeId)
    expect(check.status).toBe('unavailable')
    expect(check.message).toContain('not installed')
  })
})
