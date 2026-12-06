import { mkdtempSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProgressSample } from '@shared/ipatool/parse'

const state = vi.hoisted(() => ({
  root: '',
  activeAccount: 'a1234567',
  prepare: null as Promise<void> | null,
  calls: [] as Array<{
    options: { signal?: AbortSignal; accountId?: string }
    onProgress: (sample: ProgressSample) => void
    onTask?: (id: string) => void
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>,
}))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: vi.fn(async (...args: Parameters<typeof actual.mkdir>) => {
      if (String(args[0]) === path.join(state.root, 'downloads')) await state.prepare
      return actual.mkdir(...args)
    }),
  }
})
vi.mock('electron', () => ({ app: { getPath: () => state.root } }))
vi.mock('@main/settings', () => ({
  settingsStore: {
    getInternal: () => ({
      downloadDir: path.join(state.root, 'downloads'),
      concurrency: 1,
      resumeQueueOnLaunch: true,
      autoPurchase: false,
      defaultPlatform: '',
    }),
  },
}))
vi.mock('@main/accounts', () => ({
  accounts: { get activeId() { return state.activeAccount } },
  AccountError: class extends Error {
    constructor(message: string, readonly code: string) { super(message) }
  }
}))
vi.mock('@main/tasks', () => ({ taskRegistry: { cancel: vi.fn() } }))
vi.mock('@main/api', () => ({
  ApiError: class extends Error {},
  ipatoolApi: {
    download: (
      options: { signal?: AbortSignal; accountId?: string },
      onProgress: (sample: ProgressSample) => void,
      onTask?: (id: string) => void,
    ) =>
      new Promise((resolve, reject) => {
        state.calls.push({ options, onProgress, onTask, resolve, reject })
      }),
  },
}))

import { DownloadQueue } from '@main/queue'

let queue: DownloadQueue
beforeEach(async () => {
  state.root = mkdtempSync(path.join(os.tmpdir(), 'ipatool-queue-lifecycle-'))
  state.prepare = null
  state.calls = []
  state.activeAccount = 'a1234567'
  await mkdir(path.join(state.root, 'userData'), { recursive: true })
  const queueFile = path.join(state.root, 'userData', 'queue.json')
  queue = new DownloadQueue(() => queueFile)
  await queue.load()
})
afterEach(() => {
  queue.shutdown()
  vi.useRealTimers()
})

const enqueue = () => queue.enqueue([{ appId: 42, bundleID: 'com.example.app', name: 'App' }])[0]!
const started = (count = 1) => vi.waitFor(() => expect(state.calls).toHaveLength(count))

describe('GUI update queue hold', () => {
  it('holds newly queued jobs until every update hold is released', async () => {
    const release = queue.holdForUpdate()
    const releaseSecond = queue.holdForUpdate()
    enqueue()
    queue.setConcurrency(4)
    expect(queue.snapshot().active).toBe(0)
    expect(queue.snapshot().items[0]?.state).toBe('queued')
    release()
    release()
    expect(queue.snapshot().active).toBe(0)
    releaseSecond()
    await started()
    expect(queue.snapshot().active).toBe(1)
    state.calls[0]!.resolve({ output: '', purchased: false })
  })
  it('refuses to prepare an update while a download still owns its slot', async () => {
    const id = enqueue()
    await started()
    expect(() => queue.holdForUpdate()).toThrow('Pause active downloads')
    await queue.control(id, 'pause')
    expect(() => queue.holdForUpdate()).toThrow('Pause active downloads')
    state.calls[0]!.reject(new Error('canceled'))
    await vi.waitFor(() => expect(queue.snapshot().active).toBe(0))
    queue.holdForUpdate()()
  })
})

describe('account removal queue cleanup', () => {
  it('pins legacy rows to their resumed account before an account switch', async () => {
    queue.shutdown()
    await writeFile(path.join(state.root, 'userData', 'queue.json'), JSON.stringify({ items: [
      { id: 'legacy', appId: 42, state: 'queued', outputDir: path.join(state.root, 'downloads') }
    ] }))
    await queue.load()
    await started()
    expect(queue.snapshot().items[0]?.accountId).toBe('a1234567')
    state.activeAccount = 'aother123'
    const removeSession = vi.fn(async () => {})
    const removal = queue.withAccountRemoval('a1234567', removeSession)
    expect(state.calls[0]!.options.signal?.aborted).toBe(true)
    state.calls[0]!.reject(new Error('canceled'))
    await removal
    expect(queue.snapshot().items).toHaveLength(0)
    expect(removeSession).toHaveBeenCalledOnce()
  })

  it('waits for an exiting writer even after its queue row was removed', async () => {
    const id = enqueue()
    await started()
    await queue.control(id, 'remove')
    expect(queue.snapshot().items).toHaveLength(0)
    expect(queue.activeCount).toBe(1)
    const removeSession = vi.fn(async () => {})
    const removal = queue.withAccountRemoval('a1234567', removeSession)
    expect(removeSession).not.toHaveBeenCalled()
    await expect(queue.withAccountRemoval('a1234567', removeSession)).rejects.toMatchObject({ code: 'profile-busy' })
    state.calls[0]!.reject(new Error('canceled'))
    await removal
    expect(removeSession).toHaveBeenCalledOnce()
    expect(queue.activeCount).toBe(0)
  })

  it('waits for the account’s writer to exit, cancels its next row, and leaves other accounts running', async () => {
    const [first, next, other] = queue.enqueue([
      { appId: 51, accountId: 'a1234567' },
      { appId: 52, accountId: 'a1234567' },
      { appId: 53, accountId: 'aother123' },
    ])
    await started()
    const removeSession = vi.fn(async () => 'removed')
    const removal = queue.withAccountRemoval('a1234567', removeSession)
    expect(state.calls[0]!.options.signal?.aborted).toBe(true)
    expect(removeSession).not.toHaveBeenCalled()
    expect(queue.snapshot().items.find((item) => item.id === next)?.state).toBe('canceled')
    expect(() => queue.enqueue([{ appId: 54, accountId: 'a1234567' }])).toThrow('being removed')
    await expect(queue.control(next!, 'resume')).rejects.toThrow('being removed')
    state.calls[0]!.reject(new Error('canceled'))
    await expect(removal).resolves.toBe('removed')
    await started(2)
    expect(removeSession).toHaveBeenCalledOnce()
    expect(queue.snapshot().items.map((item) => item.id)).toEqual([other])
    expect(state.calls[1]!.options.accountId).toBe('aother123')
    expect(state.calls[1]!.options.signal?.aborted).toBe(false)
    expect(queue.snapshot().items.some((item) => item.id === first)).toBe(false)
    expect(() => queue.enqueue([{ appId: 55, accountId: 'a1234567' }])).toThrow('removed')
    state.calls[1]!.reject(new Error('test cleanup'))
  })

  it('removes paused and finished records without touching downloaded or partial files', async () => {
    const output = path.join(state.root, 'downloads')
    await mkdir(output, { recursive: true })
    await writeFile(path.join(output, 'keep.ipa'), 'finished')
    await writeFile(path.join(output, 'keep.ipa.tmp'), 'partial')
    queue.shutdown()
    await writeFile(path.join(state.root, 'userData', 'queue.json'), JSON.stringify({ items:
      ['paused', 'done', 'canceled', 'error'].map((status, index) => ({
        id: 'record' + index, appId: 100 + index, accountId: 'a1234567', state: status, outputDir: output,
      })).concat([{ id: 'unrelated', appId: 200, accountId: 'aother123', state: 'paused', outputDir: output }])
    }))
    await queue.load()
    await queue.withAccountRemoval('a1234567', async () => {})
    expect(queue.snapshot().items.map((item) => item.id)).toEqual(['unrelated'])
    expect(await readFile(path.join(output, 'keep.ipa'), 'utf8')).toBe('finished')
    expect(await readFile(path.join(output, 'keep.ipa.tmp'), 'utf8')).toBe('partial')
  })

  it('cancels folder preparation before it can start a process', async () => {
    let ready!: () => void
    state.prepare = new Promise((resolve) => { ready = resolve })
    enqueue()
    const removeSession = vi.fn(async () => {})
    const removal = queue.withAccountRemoval('a1234567', removeSession)
    expect(removeSession).not.toHaveBeenCalled()
    ready()
    await removal
    expect(state.calls).toHaveLength(0)
    expect(queue.snapshot().items).toHaveLength(0)
  })

  it('keeps the account and records when stopping times out, and allows a later retry', async () => {
    enqueue()
    await started()
    vi.useFakeTimers()
    const removeSession = vi.fn(async () => {})
    const removal = queue.withAccountRemoval('a1234567', removeSession)
    const rejected = expect(removal).rejects.toMatchObject({ code: 'profile-busy' })
    await vi.advanceTimersByTimeAsync(15_000)
    await rejected
    expect(removeSession).not.toHaveBeenCalled()
    expect(queue.snapshot().items[0]?.state).toBe('canceled')
    state.calls[0]!.reject(new Error('canceled'))
    await Promise.resolve(); await Promise.resolve()
    vi.useRealTimers()
    await queue.withAccountRemoval('a1234567', removeSession)
    expect(removeSession).toHaveBeenCalledOnce()
  })

  it('keeps queue records and permits retry if removing the session fails', async () => {
    const id = enqueue()
    await queue.control(id, 'pause')
    await vi.waitFor(() => expect(queue.activeCount).toBe(0))
    await expect(queue.withAccountRemoval('a1234567', async () => { throw new Error('disk denied') })).rejects.toThrow('disk denied')
    expect(queue.snapshot().items).toHaveLength(1)
    await queue.withAccountRemoval('a1234567', async () => {})
    expect(queue.snapshot().items).toHaveLength(0)
  })
})

describe('download cancellation lifecycle', () => {
  it('never starts a process when paused during folder preparation', async () => {
    let ready!: () => void
    state.prepare = new Promise((resolve) => {
      ready = resolve
    })
    const id = enqueue()
    await queue.control(id, 'pause')
    ready()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(state.calls).toHaveLength(0)
    expect(queue.activeCount).toBe(0)
    expect(queue.snapshot().items[0]?.state).toBe('paused')
  })

  it('waits for the old process to exit before resuming the same file', async () => {
    const id = enqueue()
    await started()
    await queue.control(id, 'pause')
    await queue.control(id, 'resume')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(state.calls).toHaveLength(1)
    state.calls[0]!.reject(new Error('canceled'))
    await started(2)
    expect(queue.snapshot().items[0]?.state).toBe('running')
    expect(queue.activeCount).toBe(1)
  })

  it('aborts pending API startup as soon as the user pauses', async () => {
    const id = enqueue()
    await started()
    expect(state.calls[0]!.options.signal?.aborted).toBe(false)
    await queue.control(id, 'pause')
    expect(state.calls[0]!.options.signal?.aborted).toBe(true)
    state.calls[0]!.reject(new Error('canceled'))
  })

  it('does not mark a canceled download done when the old process succeeds', async () => {
    const id = enqueue()
    await started()
    await queue.control(id, 'cancel')
    state.calls[0]!.resolve({ output: '/tmp/finished.ipa', purchased: false })
    await vi.waitFor(() => expect(queue.activeCount).toBe(0))
    expect(queue.snapshot().items[0]?.state).toBe('canceled')
    expect(queue.snapshot().items[0]?.outputPath).toBeNull()
  })

  it('ignores late progress and task IDs from a stopped attempt', async () => {
    const id = enqueue()
    await started()
    const old = state.calls[0]!
    await queue.control(id, 'pause')
    await queue.control(id, 'resume')
    old.reject(new Error('canceled'))
    await started(2)
    state.calls[1]!.onTask?.('new-task')
    old.onTask?.('old-task')
    old.onProgress({ received: 9999, total: 10000, percent: 99.99, speed: 1000 })
    expect(queue.snapshot().items[0]?.taskId).toBe('new-task')
    expect(queue.snapshot().items[0]?.progress.received).toBe(0)
  })
})
