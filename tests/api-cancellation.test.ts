import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunOptions, RunOutcome } from '@main/runner'

const state = vi.hoisted(() => ({
  engine: null as Promise<string> | null,
  encrypted: false,
  lease: null as Promise<void> | null,
  outcome: null as RunOutcome | null,
  release: vi.fn(),
  finish: null as ((value: RunOutcome) => void) | null,
  kill: vi.fn(),
  input: { write: vi.fn(), end: vi.fn() },
}))

vi.mock('@main/engine', () => ({
  engineManager: {
    ensure: vi.fn(async () => state.engine ?? '/ipatool'),
    childEnv: (env: unknown) => env,
  },
}))
vi.mock('@main/settings', () => ({ settingsStore: { getInternal: () => ({ verbose: false }) } }))
vi.mock('@main/credential-protocol', () => ({
  requireEncryptedSessionEngine: vi.fn(async () => {}),
  supportsEngineCommand: vi.fn(async () => false),
}))
vi.mock('@main/accounts', () => ({
  accounts: {
    acquire: vi.fn(async () => {
      await state.lease
      return {
        account: { id: 'a1234567', email: '' },
        env: state.encrypted ? { XDG_STATE_HOME: '/account/encrypted-state' } : {},
        passphrase: state.encrypted ? 'A'.repeat(43) : '',
        encryptedSession: state.encrypted,
        release: state.release,
      }
    }),
  },
}))
vi.mock('@main/runner', () => ({
  startProcess: vi.fn((_binary: string, options: RunOptions) => {
    options.onInput?.(state.input)
    for (const stream of ['stdout', 'stderr'] as const) {
      for (const line of (state.outcome?.[stream] ?? '').split('\n').filter(Boolean)) {
        options.onLine?.(line, stream, false)
        options.onChunk?.(line, stream)
      }
    }
    return {
      kill: state.kill,
      promise: state.outcome
        ? Promise.resolve(state.outcome)
        : new Promise<RunOutcome>((resolve) => {
            state.finish = resolve
          }),
    }
  }),
}))

import { IpatoolApi } from '@main/api'
import { accounts } from '@main/accounts'
import { engineManager } from '@main/engine'
import { requireEncryptedSessionEngine, supportsEngineCommand } from '@main/credential-protocol'
import { startProcess } from '@main/runner'
import { taskRegistry } from '@main/tasks'
import { MetadataPoolInput } from '@main/metadata-pool'

const outcome = (overrides: Partial<RunOutcome> = {}): RunOutcome => ({
  code: 0,
  signal: null,
  killed: false,
  timedOut: false,
  stdout: '',
  stderr: '',
  ...overrides,
})
const download = (signal?: AbortSignal, onTask?: (id: string) => void) =>
  new IpatoolApi().download(
    { selector: { appId: 42 }, output: '/downloads', signal },
    () => {},
    onTask,
  )

beforeEach(() => {
  taskRegistry.clear()
  vi.clearAllMocks()
  state.engine = null
  state.encrypted = false
  state.lease = null
  state.outcome = null
  state.finish = null
})
afterEach(() => {
  taskRegistry.clear()
})

function payload(value: Record<string, unknown>): void {
  state.outcome = outcome({ stdout: JSON.stringify({ level: 'info', success: true, ...value }) })
}

describe('typed API results and error propagation', () => {
  it('keeps one encrypted process for changing metadata queues and streams pool status and items', async () => {
    vi.mocked(supportsEngineCommand).mockResolvedValueOnce(true)
    state.encrypted = true
    const controller = new AbortController()
    const input = new MetadataPoolInput(['a', 'b'])
    const onItem = vi.fn(), onState = vi.fn()
    const pending = new IpatoolApi().getVersionMetadataPool({ appId: 42 }, input, 'iphone', 8, controller.signal, onItem, onState)
    await vi.waitFor(() => expect(startProcess).toHaveBeenCalledOnce())
    const options = vi.mocked(startProcess).mock.calls[0]![1]
    expect(options.args[0]).toBe('get-version-metadata-pool')
    expect(options.sessionKeyInput).toHaveLength(43)
    expect(options.timeoutMs).toBeUndefined()
    input.update(['b', 'c'])
    options.onLine!('{"metadataActive":["b"],"metadataQueued":["c"]}', 'stdout', false)
    options.onLine!('{"externalVersionID":"c","displayVersion":"3"}', 'stdout', false)
    options.onLine!('{"externalVersionID":"c","displayVersion":"duplicate"}', 'stdout', false)
    options.onLine!('{"externalVersionID":"unrequested","displayVersion":"other"}', 'stdout', false)
    expect(onState).toHaveBeenCalledExactlyOnceWith({ active: ['b'], queued: ['c'] })
    expect(onItem).toHaveBeenCalledOnce()
    expect(onItem.mock.calls[0]![0].externalVersionID).toBe('c')
    input.update(null)
    expect(state.input.end).toHaveBeenCalledOnce()
    state.finish!(outcome())
    const result = await pending
    expect(result?.items.map((item) => item.externalVersionID)).toEqual(['c'])
    expect(accounts.acquire).toHaveBeenCalledOnce()
    expect(state.release).toHaveBeenCalledOnce()
    expect(state.input.write).toHaveBeenCalledTimes(2)
  })

  it('keeps login and its 2FA retry on the encrypted protocol', async () => {
    state.encrypted = true
    payload({ name: 'Synthetic', email: 'synthetic@example.invalid' })
    const api = new IpatoolApi()
    await api.login('synthetic@example.invalid', 'SYNTHETIC', undefined, 'a1234567')
    await api.login('synthetic@example.invalid', 'SYNTHETIC', '123456', 'a1234567')
    expect(startProcess).toHaveBeenCalledTimes(2)
    for (const [, options] of vi.mocked(startProcess).mock.calls) {
      expect(options.args).toContain('--gui-encrypted-session-v1')
      expect(options.args).not.toContain('--keychain-passphrase')
      expect(options.sessionKeyInput).toBe('A'.repeat(43))
    }
    expect(accounts.acquire).toHaveBeenNthCalledWith(1, 'a1234567', { touch: true, forLogin: true })
    expect(accounts.acquire).toHaveBeenNthCalledWith(2, 'a1234567', { touch: true, forLogin: true })
  })

  it('uses the encrypted-session protocol without putting its key into argv, environment or task history', async () => {
    state.encrypted = true
    payload({ name: 'Example', email: 'test@example.com' })
    await expect(new IpatoolApi().accountInfo()).resolves.toMatchObject({ email: 'test@example.com' })
    expect(requireEncryptedSessionEngine).toHaveBeenCalledWith('/ipatool')
    const options = vi.mocked(startProcess).mock.calls[0]![1]
    expect(options.sessionKeyInput).toBe('A'.repeat(43))
    expect(options.args).toContain('--gui-encrypted-session-v1')
    expect(options.args).toContain('/account/encrypted-state/ipatool')
    expect(options.args).not.toContain('--keychain-passphrase')
    expect(JSON.stringify(options.args)).not.toContain('A'.repeat(43))
    expect(JSON.stringify(options.env)).not.toContain('A'.repeat(43))
    expect(JSON.stringify(taskRegistry.list())).not.toContain('A'.repeat(43))
    expect(state.release).toHaveBeenCalledOnce()
  })

  it('blocks an incompatible module engine and releases the account without starting a command', async () => {
    state.encrypted = true
    vi.mocked(requireEncryptedSessionEngine).mockRejectedValueOnce(new Error('compatible Nightly required'))
    await expect(new IpatoolApi().accountInfo()).rejects.toThrow('compatible Nightly')
    expect(startProcess).not.toHaveBeenCalled()
    expect(state.release).toHaveBeenCalledOnce()
  })

  it.each([['auth', 'info', '--'], ['auth', 'info', '--gui-state-dir=/other']])('rejects flags that can escape the encrypted account directory: %s', async (...args) => {
    state.encrypted = true
    await expect(new IpatoolApi().runRaw(args as string[], false)).rejects.toThrow('reserved')
    expect(startProcess).not.toHaveBeenCalled()
    expect(state.release).toHaveBeenCalledOnce()
  })
  it('normalizes app search results and uses the server count when present', async () => {
    const api = new IpatoolApi()
    const app = { id: 42, bundleID: 'com.example.app', name: 'App', version: '1', price: 0 }
    payload({ apps: [app] })
    expect(await api.search('app')).toEqual({ count: 1, apps: [app] })
    payload({ apps: [app], count: 12 })
    expect(await api.search('app', 20, 'iphone')).toEqual({ count: 12, apps: [app] })
  })

  it('returns version IDs and falls back to the requested metadata identifier', async () => {
    const api = new IpatoolApi()
    payload({
      bundleID: 'com.example.app',
      externalVersionIdentifiers: ['1', '2'],
      latestExternalVersionID: '2',
    })
    expect(await api.listVersions({ appId: 42 })).toMatchObject({
      externalVersionIdentifiers: ['1', '2'],
      latestExternalVersionID: '2',
    })
    payload({ displayVersion: '1.0' })
    expect(await api.getVersionMetadata({ appId: 42 }, '1')).toEqual({
      externalVersionID: '1',
      displayVersion: '1.0',
      releaseDate: undefined,
    })
    payload({ externalVersionID: '2', displayVersion: '2.0', releaseDate: '2026-01-01' })
    expect(await api.getVersionMetadata({ appId: 42 }, '1', 'ipad')).toMatchObject({
      externalVersionID: '2',
      releaseDate: '2026-01-01',
    })
    payload({ externalVersionIdentifiers: [] })
    expect(await api.listVersions({ bundleID: 'com.example.app' }, 'macos')).toMatchObject({
      latestExternalVersionID: undefined,
    })
  })

  it('streams completed items before exit, ignores diagnostics and duplicates, and returns items in requested order', async () => {
    vi.mocked(supportsEngineCommand).mockResolvedValueOnce(true)
    const received = vi.fn()
    let settled = false
    const pending = new IpatoolApi().getVersionMetadataBatch(
      { appId: 42 }, ['slow', 'fast'], 'iphone', 8, undefined, received,
    ).finally(() => { settled = true })
    await vi.waitFor(() => expect(startProcess).toHaveBeenCalledOnce())
    const options = vi.mocked(startProcess).mock.calls[0]![1]
    const emit = (event: Record<string, unknown>) => options.onLine?.(JSON.stringify(event), 'stdout', false)
    emit({ externalVersionID: 'fast', message: 'resolving' })
    emit({ externalVersionID: 'foreign', displayVersion: '9.0' })
    expect(received).not.toHaveBeenCalled()
    emit({ externalVersionID: 'fast', displayVersion: '2.0' })
    expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalVersionID: 'fast', displayVersion: '2.0' }))
    expect(settled).toBe(false)
    expect(state.release).not.toHaveBeenCalled()
    emit({ externalVersionID: 'fast', displayVersion: 'duplicate' })
    emit({ externalVersionID: 'slow', itemError: 'unavailable' })
    expect(received).toHaveBeenCalledTimes(2)
    state.finish!(outcome())
    await expect(pending).resolves.toMatchObject({ items: [
      { externalVersionID: 'slow', error: 'unavailable' },
      { externalVersionID: 'fast', displayVersion: '2.0' },
    ] })
    expect(state.release).toHaveBeenCalledOnce()
  })

  it('stops streaming items after cancellation even if the child emits more output', async () => {
    vi.mocked(supportsEngineCommand).mockResolvedValueOnce(true)
    const received = vi.fn()
    const controller = new AbortController()
    const pending = new IpatoolApi().getVersionMetadataBatch({ appId: 42 }, ['a', 'b'], 'iphone', 2, controller.signal, received)
    await vi.waitFor(() => expect(startProcess).toHaveBeenCalledOnce())
    const options = vi.mocked(startProcess).mock.calls[0]![1]
    options.onLine?.(JSON.stringify({ externalVersionID: 'a', displayVersion: '1.0' }), 'stdout', false)
    controller.abort()
    options.onLine?.(JSON.stringify({ externalVersionID: 'b', displayVersion: '2.0' }), 'stdout', false)
    expect(received).toHaveBeenCalledOnce()
    state.finish!(outcome({ code: null, killed: true, signal: 'SIGTERM' }))
    await expect(pending).rejects.toThrow()
    expect(state.release).toHaveBeenCalledOnce()
  })

  it('detects unsupported batch engines so the renderer can use individual metadata calls', async () => {
    await expect(
      new IpatoolApi().getVersionMetadataBatch({ appId: 42 }, ['1', '2'], 'ipad', 8),
    ).resolves.toBeNull()
    expect(supportsEngineCommand).toHaveBeenCalledWith('/ipatool', 'get-version-metadata-batch')
    expect(accounts.acquire).not.toHaveBeenCalled()
    expect(startProcess).not.toHaveBeenCalled()
  })

  it('parses ordered batch metadata and item-level errors from one engine invocation', async () => {
    vi.mocked(supportsEngineCommand).mockResolvedValueOnce(true)
    state.outcome = outcome({
      stdout: [
        JSON.stringify({ level: 'info', success: true, externalVersionID: '1', displayVersion: '1.0' }),
        JSON.stringify({ level: 'info', success: true, externalVersionID: '2', itemError: 'not available' }),
      ].join('\n'),
    })
    await expect(
      new IpatoolApi().getVersionMetadataBatch({ appId: 42 }, ['1', '2'], 'ipad', 2),
    ).resolves.toEqual({
      items: [
        { externalVersionID: '1', displayVersion: '1.0', releaseDate: undefined, error: undefined },
        { externalVersionID: '2', displayVersion: '', releaseDate: undefined, error: 'not available' },
      ],
    })
    expect(startProcess).toHaveBeenCalledOnce()
    expect(vi.mocked(startProcess).mock.calls[0]![1].args).toEqual([
      'get-version-metadata-batch',
      '-i',
      '42',
      '--external-version-id',
      '1',
      '--external-version-id',
      '2',
      '--concurrency',
      '2',
      '--platform',
      'ipad',
      '--format',
      'json',
      '--non-interactive',
    ])
  })

  it('marks a missing batch result as failed instead of assigning another version’s metadata', async () => {
    vi.mocked(supportsEngineCommand).mockResolvedValueOnce(true)
    state.outcome = outcome({
      stdout: JSON.stringify({ level: 'info', success: true, externalVersionID: 'other', displayVersion: '9.9' }),
    })
    await expect(
      new IpatoolApi().getVersionMetadataBatch({ appId: 42 }, ['requested'], 'ipad', 1),
    ).resolves.toEqual({
      items: [
        {
          externalVersionID: 'requested',
          displayVersion: '',
          releaseDate: undefined,
          error: 'The engine returned no metadata for this version',
        },
      ],
    })
  })

  it('keeps server pagination metadata and supplies missing page defaults', async () => {
    const api = new IpatoolApi()
    payload({ apps: [] })
    expect(await api.listPurchases()).toEqual({ apps: [], count: 0, totalCount: 0, page: 1 })
    payload({ apps: [], count: 4, totalCount: 20, page: 3 })
    expect(await api.listPurchases(3, 50, 'iphone')).toMatchObject({
      count: 4,
      totalCount: 20,
      page: 3,
    })
    payload({ alreadyOwned: true })
    expect(await api.purchase({ appId: 42 })).toEqual({ alreadyOwned: true })
    payload({})
    expect(await api.purchase({ appId: 42 }, 'iphone')).toEqual({ alreadyOwned: false })
  })

  it('distinguishes a signed-in identity from an unavailable session and revokes successfully', async () => {
    const api = new IpatoolApi()
    payload({ name: 'Me', email: 'me@example.com' })
    expect(await api.accountInfo('a1234567')).toEqual({ name: 'Me', email: 'me@example.com' })
    expect(await api.accountInfoOrNull()).toEqual({ name: 'Me', email: 'me@example.com' })
    expect(await api.revoke('a1234567')).toEqual({ revoked: true })
    state.outcome = outcome({ code: 1, stderr: 'not signed in' })
    expect(await api.accountInfoOrNull()).toBeNull()
  })

  it('returns successful login identities with the submitted email as a fallback', async () => {
    const api = new IpatoolApi()
    payload({ name: 'Me', email: 'server@example.com' })
    expect(await api.login('me@example.com', 'password', '123456')).toMatchObject({
      status: 'ok',
      account: { email: 'server@example.com' },
    })
    payload({ name: 'Me' })
    expect(await api.login('me@example.com', 'password')).toMatchObject({
      status: 'ok',
      account: { email: 'me@example.com' },
    })
  })

  it('recognizes 2FA even when upstream exits zero and handles unstructured login failures', async () => {
    const api = new IpatoolApi()
    state.outcome = outcome({ stdout: '2FA code is required' })
    expect(await api.login('me@example.com', 'password')).toMatchObject({ status: 'needs-2fa' })
    state.outcome = outcome({ code: 1, stdout: '' })
    expect(await api.login('me@example.com', 'password')).toMatchObject({
      status: 'error',
      message: 'ipatool exited with code 1',
    })
    state.outcome = outcome({ code: 1, stderr: 'unexpected response' })
    expect(await api.login('me@example.com', 'password')).toMatchObject({
      status: 'error',
      message: expect.stringContaining('unexpected response'),
    })
    state.outcome = outcome({
      code: 1,
      stdout: JSON.stringify({ level: 'error', error: 'invalid credentials' }),
    })
    expect(await api.login('me@example.com', 'password')).toMatchObject({ account: null })
  })

  it('reports timeouts as structured login failures and always releases the account', async () => {
    state.outcome = outcome({ timedOut: true, killed: true, code: null })
    expect(await new IpatoolApi().login('me@example.com', 'password')).toMatchObject({
      status: 'error',
      message: 'ipatool timed out',
    })
    expect(state.release).toHaveBeenCalledTimes(1)
    state.engine = Promise.reject(new Error('engine unavailable'))
    await expect(new IpatoolApi().login('me@example.com', 'password')).rejects.toThrow(
      'engine unavailable',
    )
  })

  it.each(['debug', 'warn', 'info', 'trace', 'error'])(
    'preserves %s task logs and raw output',
    async (level) => {
      state.outcome = outcome({
        stdout: JSON.stringify({ level, message: 'log entry' }),
        stderr: 'diagnostic',
      })
      const api = new IpatoolApi()
      expect(await api.runRaw(['search', 'app'])).toContain('diagnostic')
      expect(taskRegistry.list()[0]?.lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining('log entry') }),
        ]),
      )
      api.cancelTask('missing')
    },
  )
})

describe('download startup cancellation', () => {
  it('does no work for an already canceled download', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(download(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(engineManager.ensure).not.toHaveBeenCalled()
    expect(startProcess).not.toHaveBeenCalled()
  })

  it('does not acquire an account after cancellation during engine detection', async () => {
    let resolve!: (value: string) => void
    state.engine = new Promise((done) => {
      resolve = done
    })
    const controller = new AbortController()
    const pending = download(controller.signal)
    controller.abort()
    resolve('/ipatool')
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(accounts.acquire).not.toHaveBeenCalled()
    expect(startProcess).not.toHaveBeenCalled()
  })

  it('releases an acquired lease without spawning when canceled while waiting for it', async () => {
    let resolve!: () => void
    state.lease = new Promise((done) => {
      resolve = done
    })
    const controller = new AbortController()
    const pending = download(controller.signal)
    await vi.waitFor(() => expect(accounts.acquire).toHaveBeenCalledTimes(1))
    controller.abort()
    resolve()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(state.release).toHaveBeenCalledTimes(1)
    expect(startProcess).not.toHaveBeenCalled()
    expect(taskRegistry.runningCount()).toBe(0)
  })

  it('registers the process canceller before publishing the task ID', async () => {
    let canceled = false
    const pending = download(undefined, (id) => {
      canceled = taskRegistry.cancel(id)
    })
    await vi.waitFor(() => expect(startProcess).toHaveBeenCalledTimes(1))
    expect(canceled).toBe(true)
    expect(state.kill).toHaveBeenCalledTimes(1)
    state.finish!(outcome({ code: null, killed: true, signal: 'SIGTERM' }))
    await expect(pending).rejects.toThrow()
    expect(state.release).toHaveBeenCalledTimes(1)
  })

  it('kills the running child on abort and removes its listener after exit', async () => {
    const controller = new AbortController()
    const pending = download(controller.signal)
    await vi.waitFor(() => expect(startProcess).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(state.kill).toHaveBeenCalledTimes(1)
    state.finish!(outcome({ code: null, killed: true, signal: 'SIGTERM' }))
    await expect(pending).rejects.toThrow()
    expect(taskRegistry.runningCount()).toBe(0)
  })

  it('cancels storefront retry backoff without launching a second process', async () => {
    state.outcome = outcome({ code: 1, stderr: 'available storefronts request failed' })
    const controller = new AbortController()
    const pending = download(controller.signal)
    await vi.waitFor(() => expect(state.release).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(startProcess).toHaveBeenCalledTimes(1)
  })
})
