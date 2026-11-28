import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunOutcome } from '@main/runner'

const state = vi.hoisted(() => ({
  engine: null as Promise<string> | null,
  lease: null as Promise<void> | null,
  outcome: null as RunOutcome | null,
  release: vi.fn(),
  finish: null as ((value: RunOutcome) => void) | null,
  kill: vi.fn(),
}))

vi.mock('@main/engine', () => ({
  engineManager: {
    ensure: vi.fn(async () => state.engine ?? '/ipatool'),
    childEnv: (env: unknown) => env,
  },
}))
vi.mock('@main/settings', () => ({ settingsStore: { getInternal: () => ({ verbose: false }) } }))
vi.mock('@main/accounts', () => ({
  accounts: {
    acquire: vi.fn(async () => {
      await state.lease
      return {
        account: { id: 'a1234567', email: '' },
        env: {},
        passphrase: '',
        release: state.release,
      }
    }),
  },
}))
vi.mock('@main/runner', () => ({
  startProcess: vi.fn(() => ({
    kill: state.kill,
    promise: state.outcome
      ? Promise.resolve(state.outcome)
      : new Promise<RunOutcome>((resolve) => {
          state.finish = resolve
        }),
  })),
}))

import { IpatoolApi } from '@main/api'
import { accounts } from '@main/accounts'
import { engineManager } from '@main/engine'
import { startProcess } from '@main/runner'
import { taskRegistry } from '@main/tasks'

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
  state.lease = null
  state.outcome = null
  state.finish = null
})
afterEach(() => {
  taskRegistry.clear()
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
